'use strict';

const fs = require('node:fs/promises');
const { O_RDONLY, O_NOFOLLOW } = require('node:fs').constants;
const { randomUUID } = require('node:crypto');
const os = require('node:os');
const path = require('node:path');
const store = require('./store');
const { renderReview } = require('./review-file');
const uuid = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i;
const results = new Set(['sent', 'failed', 'uncertain']);

function isId(value) {
  return typeof value === 'string' && uuid.test(value);
}

function validLocation(location) {
  if (location === undefined || location?.kind === 'unavailable' || location?.kind === 'outdated') return true;
  if (!['exact', 'moved', 'modified'].includes(location?.kind)) return false;
  return [location.range?.start, location.range?.end].every(point =>
    Number.isSafeInteger(point?.line) && point.line >= 0 &&
    Number.isSafeInteger(point?.character) && point.character >= 0);
}

function validEvent(event) {
  if (!isId(event?.id)) return false;
  if (event.type === 'complete') return store.isReviewCompletion(event);
  if (event.type === 'bind') return event.sessionId === null || isId(event.sessionId);
  if (!isId(event.sessionId)) return false;
  if (event.type === 'finish') return isId(event.attemptId) && results.has(event.result);
  return event.type === 'begin' && typeof event.host === 'string' && event.host.length > 0 &&
    Number.isSafeInteger(event.pid) && event.pid > 0 && event.pid <= 0x7fffffff &&
    Number.isSafeInteger(event.startedAt) && event.startedAt > 0 &&
    (event.retryOf === undefined || isId(event.retryOf)) &&
    Array.isArray(event.entries) && event.entries.length > 0 &&
    event.entries.every(entry => isId(entry?.threadId) && isId(entry.reviewerEventId) && isId(entry.throughEventId) &&
      validLocation(entry.currentLocation));
}

async function directory(root, create) {
  const events = await store.files.eventDirectory(root, create);
  if (!events) return;
  const dir = path.join(path.dirname(events), 'submissions');
  if (await store.files.directory(dir, create)) return dir;
}

function sessionState(state, id) {
  if (!state.sessions.has(id)) state.sessions.set(id, { sent: new Map(), pending: null });
  return state.sessions.get(id);
}

async function readState(dir) {
  const state = { reviewId: null, binding: null, sessions: new Map(), retiredAttempts: new Map(), sequence: 0 };
  if (!dir) return state;
  for (const name of await store.files.eventFiles(dir)) {
    const file = path.join(dir, name);
    const fd = await fs.open(file, O_RDONLY | (O_NOFOLLOW || 0));
    let event;
    try {
      event = JSON.parse(await fd.readFile('utf8'));
      if (!validEvent(event)) throw new Error('Invalid event fields.');
    } catch (error) {
      throw new Error('Invalid review submission history at ' + file + ': ' + error.message);
    } finally {
      await fd.close();
    }
    if (++state.sequence !== Number.parseInt(name, 10)) throw new Error('Missing review submission history before ' + file);
    if (event.type === 'complete') {
      // A queue command already in flight can still acknowledge its original attempt.
      for (const [sessionId, { pending }] of state.sessions) {
        for (let attempt = pending; attempt; attempt = attempt.previous) {
          state.retiredAttempts.set(attempt.id, sessionId);
        }
      }
      state.reviewId = event.id;
      state.binding = null;
      state.sessions.clear();
      continue;
    }
    if (event.type === 'bind') {
      state.binding = event.sessionId;
      continue;
    }
    if (event.type === 'finish' && state.retiredAttempts.get(event.attemptId) === event.sessionId) {
      if (event.result !== 'uncertain') state.retiredAttempts.delete(event.attemptId);
      continue;
    }
    const session = sessionState(state, event.sessionId);
    if (event.type === 'begin' && state.binding === event.sessionId && event.retryOf === session.pending?.id) {
      session.pending = { ...event, previous: session.pending, uncertain: false };
    } else if (event.type === 'finish' && session.pending?.id === event.attemptId) {
      if (event.result === 'sent') {
        for (const entry of session.pending.entries) session.sent.set(entry.threadId, entry.reviewerEventId);
      }
      if (event.result === 'uncertain') {
        session.pending.uncertain = true;
      } else if (event.result === 'failed' && session.pending.previous) {
        session.pending = session.pending.previous;
        session.pending.uncertain = true;
      } else {
        session.pending = null;
      }
    } else {
      throw new Error('Invalid review submission history at ' + file);
    }
  }
  return state;
}

// Each transition claims the next immutable journal slot. Losing a race means
// evaluating the operation again against the winning window's state.
async function transition(root, decide) {
  const dir = await directory(root, true);
  for (;;) {
    const state = await readState(dir);
    const { event, value } = await decide(state, dir);
    if (!event || await store.files.publish(dir, state.sequence + 1, event)) return value;
  }
}

function requireReview(currentReviewId, reviewId) {
  if (reviewId !== undefined && currentReviewId !== reviewId) {
    const error = new Error('This review has been completed.');
    error.code = 'REVIEW_COMPLETED';
    throw error;
  }
}

function activeTransition(root, reviewId, decide) {
  return transition(root, (state, dir) => {
    requireReview(state.reviewId, reviewId);
    // A competing completion can win a journal slot between reading and writing.
    reviewId = state.reviewId;
    return decide(state, dir);
  });
}

async function getBinding(root, reviewId) {
  const state = await readState(await directory(root, false));
  requireReview(state.reviewId, reviewId);
  return state.binding;
}

async function setBinding(root, sessionId, reviewId) {
  if (sessionId !== null && !isId(sessionId)) {
    throw new Error('Expected a Codex thread UUID to bind to this worktree.');
  }
  if (sessionId === null && await getBinding(root, reviewId) === null) return;
  return activeTransition(root, reviewId, state => {
    if (state.binding === sessionId) return {};
    const pending = state.sessions.get(state.binding)?.pending;
    if (pending && isBusy(pending)) throw new Error('Finish Review is already sending to the current Codex session.');
    return { event: { id: randomUUID(), type: 'bind', sessionId } };
  });
}

function isBusy(attempt) {
  if (attempt.uncertain) return false;
  // A disconnected or killed sender may never record Codex's acknowledgement.
  // After the delivery timeout, require explicit confirmation before any retry.
  if (Date.now() - attempt.startedAt > 5 * 60_000) return false;
  if (attempt.host !== os.hostname()) return true;
  try {
    process.kill(attempt.pid, 0);
    return true;
  } catch (error) {
    return error.code !== 'ESRCH';
  }
}

function recoverSnapshot(threads, entries) {
  return entries.map(entry => {
    const thread = threads.find(t => t.id === entry.threadId);
    const index = thread?.history.findIndex(event => event.id === entry.throughEventId);
    if (index === undefined || index < 0) throw new Error('The submitted review history is missing for ' + entry.threadId);
    const history = thread.history.slice(0, index + 1);
    return { ...thread, currentLocation: entry.currentLocation, status: 'open', updatedAt: history.at(-1).createdAt, history,
      messages: history.filter(event => event.type === 'created' || event.type === 'reply') };
  });
}

async function beginSubmission(root, sessionId, { retryAttemptId, reviewId } = {}) {
  const result = await activeTransition(root, reviewId, async (state, dir) => {
    if (retryAttemptId && state.retiredAttempts.has(retryAttemptId)) return { value: { status: 'completed' } };
    if (!sessionId || state.binding !== sessionId) throw new Error('The selected Codex session changed. Run Finish Review again.');
    const { sent, pending } = sessionState(state, sessionId);
    if (pending) {
      const busy = isBusy(pending);
      if (busy || pending.id !== retryAttemptId) {
        return { value: { status: busy ? 'busy' : 'uncertain', attemptId: pending.id } };
      }
    }
    if (retryAttemptId && !pending) return { value: { status: 'empty' } };
    const all = await store.readThreads(root);
    let entries = [];
    let threads = [];
    if (pending) {
      entries = pending.entries;
      try {
        threads = recoverSnapshot(all, entries);
      } catch (error) {
        // Completion can archive the snapshot between the journal and thread reads.
        requireReview(await store.activeReviewId(root), state.reviewId);
        throw error;
      }
    } else {
      for (const thread of all) {
        if (thread.status !== 'open') continue;
        const reviewer = store.latestReviewerEvent(thread);
        if (!reviewer || reviewer.id === sent.get(thread.id)) continue;
        entries.push({ threadId: thread.id, throughEventId: thread.history.at(-1).id,
          reviewerEventId: reviewer.id, currentLocation: thread.currentLocation });
        threads.push(thread);
      }
    }
    if (!entries.length) return { value: { status: 'empty' } };
    const attemptId = randomUUID();
    const event = { type: 'begin', id: attemptId, sessionId, entries, host: os.hostname(), pid: process.pid, startedAt: Date.now() };
    if (pending) event.retryOf = pending.id;
    const reviewPath = path.join(dir, attemptId + '.md');
    return { event, value: { status: 'ready', reviewId: state.reviewId, attemptId, entries, reviewPath, threads } };
  });
  if (result.status !== 'ready') return result;
  const { threads, ...claim } = result;
  try {
    const file = await fs.open(claim.reviewPath, 'wx', 0o600);
    try {
      await file.writeFile(renderReview(threads), 'utf8');
      await file.sync();
    } finally {
      await file.close();
    }
  } catch (error) {
    await finishSubmission(root, claim.attemptId, 'failed');
    throw error;
  }
  return claim;
}

async function finishSubmission(root, attemptId, result) {
  if (!isId(attemptId) || !results.has(result)) throw new Error('Invalid review delivery result.');
  return transition(root, state => {
    const retired = state.retiredAttempts.get(attemptId);
    if (retired) {
      return { event: { id: randomUUID(), type: 'finish', sessionId: retired, attemptId, result } };
    }
    for (const [sessionId, session] of state.sessions) {
      if (session.pending?.id === attemptId) {
        return { event: { id: randomUUID(), type: 'finish', sessionId, attemptId, result } };
      }
    }
    return {};
  });
}

async function confirmReceipt(root, sessionId, attemptId) {
  return transition(root, state => {
    const pending = state.sessions.get(sessionId)?.pending;
    if (state.binding !== sessionId || !pending || pending.id !== attemptId || isBusy(pending)) return { value: false };
    return { event: { id: randomUUID(), type: 'finish', sessionId, attemptId, result: 'sent' }, value: true };
  });
}

module.exports = { getBinding, setBinding, beginSubmission, finishSubmission, confirmReceipt };

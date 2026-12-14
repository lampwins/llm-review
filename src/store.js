'use strict';

const fs = require('node:fs/promises');
const { O_RDONLY, O_NOFOLLOW } = require('node:fs').constants;
const path = require('node:path');
const { randomUUID } = require('node:crypto');
const { locateAnchor } = require('./anchors');
const { renderReview, threadUrl, latestReviewerEvent, installCli, redirectLegacyCli, writeGenerated, markdownMarker } = require('./review-file');
const { ensureReviewHome, workspaceLocation, canonicalPath, directory, readRegular } = require('./storage-paths');

const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const eventName = /^\d{12}\.json$/;

function requireText(value, label) {
  if (typeof value !== 'string' || !value.trim()) throw new Error(`${label} must contain text.`);
}

function requireActor(actor) {
  if (actor !== 'reviewer' && actor !== 'agent') throw new Error('Invalid review event actor.');
}

function validateSelection(file, anchor) {
  if (typeof file !== 'string' || file.includes('\0') || file.includes('\\') ||
      /^[a-z]:/i.test(file) || file.split('/').some(part => !part || part === '.' || part === '..')) {
    throw new Error('The reviewed file must have a workspace-relative path.');
  }
  const validPosition = p => p && Number.isSafeInteger(p.line) && p.line >= 0 &&
    Number.isSafeInteger(p.character) && p.character >= 0;
  if (!anchor || !validPosition(anchor.start) || !validPosition(anchor.end) ||
      typeof anchor.text !== 'string' || typeof anchor.before !== 'string' || typeof anchor.after !== 'string' ||
      anchor.start.line > anchor.end.line ||
      (anchor.start.line === anchor.end.line && anchor.start.character > anchor.end.character)) {
    throw new Error('Invalid review selection.');
  }
  if (anchor.windows !== undefined) {
    const limits = [anchor.before.length, anchor.after.length];
    if (!Array.isArray(anchor.windows) || !anchor.windows.every(pair =>
      Array.isArray(pair) && pair.length === 2 && pair.every((value, i) =>
        Number.isSafeInteger(value) && value >= 0 && value <= limits[i]))) {
      throw new Error('Invalid review selection context windows.');
    }
  }
  if (anchor.flankLengths != null) {
    const limits = [anchor.before.length, anchor.after.length];
    if (!Array.isArray(anchor.flankLengths) || anchor.flankLengths.length !== 2 ||
        !anchor.flankLengths.every((n, i) => Number.isSafeInteger(n) && n > 0 && n <= limits[i])) {
      throw new Error('Invalid review selection context lengths.');
    }
  }
  if ((anchor.sourceDigest !== undefined && typeof anchor.sourceDigest !== 'string') ||
      (anchor.gitRef !== undefined && typeof anchor.gitRef !== 'string')) {
    throw new Error('Invalid review selection source.');
  }
}

async function copyLegacyFile(source, destination) {
  const text = await readRegular(source);
  if (text === undefined) throw new Error('Missing legacy review file at ' + source);
  await fs.writeFile(destination, text, { flag: 'wx', mode: 0o600 });
}

async function importLegacy(legacy, staging) {
  const events = path.join(legacy, 'events');
  for (const item of await fs.readdir(events, { withFileTypes: true })) {
    if (!uuid.test(item.name)) continue;
    const source = path.join(events, item.name);
    await directory(source, false);
    const dest = path.join(staging, 'events', item.name);
    await directory(dest, true);
    const files = await eventFiles(source);
    for (const name of files) await copyLegacyFile(path.join(source, name), path.join(dest, name));
    await loadThread(dest, item.name, files);
  }
  const submissions = path.join(legacy, 'submissions');
  if (await directory(submissions, false)) {
    const dest = path.join(staging, 'submissions');
    await directory(dest, true);
    for (const name of await fs.readdir(submissions)) {
      if (eventName.test(name) || (name.endsWith('.md') && uuid.test(name.slice(0, -3)))) {
        await copyLegacyFile(path.join(submissions, name), path.join(dest, name));
      }
    }
  }
}

async function eventDirectory(workspace, create) {
  const { root, identity, exists, dir, stored } = await workspaceLocation(workspace);
  const events = path.join(dir, 'events');
  const legacy = path.join(root, '.llm-review');
  if (stored) {
    if (create && !exists) throw new Error('Expected a workspace folder at ' + root);
    if (exists && stored.root !== root) {
      await writeGenerated(path.join(dir, 'workspace.json'), JSON.stringify({ ...stored, root, identity }) + '\n',
        previous => JSON.parse(previous).identity === identity);
    }
    if (exists && stored.importedLegacy) await redirectLegacyCli(legacy);
    if (await directory(events, create)) return events;
    return;
  }
  if (!exists) {
    if (create) throw new Error('Expected a workspace folder at ' + root);
    return;
  }
  const migrate = await directory(legacy, false) && await directory(path.join(legacy, 'events'), false);
  if (!migrate && !create) return;
  await ensureReviewHome();
  const trees = path.dirname(dir);
  await directory(trees, true);
  const staging = await fs.mkdtemp(path.join(trees, '.init-'));
  try {
    await directory(path.join(staging, 'events'), true);
    const metadata = { root, identity };
    if (migrate) metadata.importedLegacy = true;
    await fs.writeFile(path.join(staging, 'workspace.json'), JSON.stringify(metadata) + '\n', { mode: 0o600 });
    if (migrate) await importLegacy(legacy, staging);
    // Publishing the entire directory at once prevents other editors from
    // appending to a partially imported event stream or submission journal.
    try { await fs.rename(staging, dir); }
    catch (error) {
      if (!['EEXIST', 'ENOTEMPTY', 'EPERM'].includes(error.code) || !await directory(dir, false)) throw error;
      return eventDirectory(workspace, create);
    }
  } finally {
    await fs.rm(staging, { recursive: true, force: true });
  }
  if (migrate) await redirectLegacyCli(legacy);
  return events;
}

async function eventFiles(dir) {
  const entries = await fs.readdir(dir, { withFileTypes: true });
  const names = [];
  for (const entry of entries) {
    if (!eventName.test(entry.name)) continue;
    if (!entry.isFile()) throw new Error(`Expected a review event file at ${path.join(dir, entry.name)}.`);
    names.push(entry.name);
  }
  return names.sort();
}

function applyEvent(thread, event, threadId) {
  const { id, type, author, createdAt, body } = event;
  if (typeof id !== 'string' || !uuid.test(id) || typeof createdAt !== 'string' ||
      !Number.isFinite(Date.parse(createdAt))) throw new Error('Invalid event metadata.');
  requireText(author, 'Author');
  const message = { id, author, createdAt, body };
  const entry = { id, type, author, createdAt };
  if (event.actor !== undefined) {
    requireActor(event.actor);
    entry.actor = event.actor;
    message.actor = event.actor;
  }
  if (type === 'created') {
    if (thread) throw new Error('Duplicate creation event.');
    validateSelection(event.path, event.anchor);
    thread = {
      id: threadId, path: event.path, anchor: event.anchor, status: 'open', messages: [],
      history: [], createdAt, updatedAt: createdAt,
    };
  }
  if (!thread) throw new Error('Thread is missing its creation event.');
  switch (type) {
    case 'created':
    case 'reply':
      requireText(body, 'Comment');
      entry.body = body;
      thread.messages.push(message);
      break;
    case 'resolved':
      thread.status = 'resolved';
      break;
    case 'reopened':
      thread.status = 'open';
      break;
    default:
      throw new Error(`Unknown event type "${type}".`);
  }
  thread.history.push(entry);
  thread.updatedAt = createdAt;
  return thread;
}

async function loadThread(dir, id, files) {
  let thread;
  for (const name of files) {
    const file = path.join(dir, name);
    try {
      const handle = await fs.open(file, O_RDONLY | (O_NOFOLLOW || 0));
      try {
        thread = applyEvent(thread, JSON.parse(await handle.readFile('utf8')), id);
      } finally {
        await handle.close();
      }
    } catch (err) {
      throw new Error(`Cannot read review event ${file}: ${err.message}`);
    }
  }
  return thread;
}

function isReviewCompletion(event) {
  return event?.type === 'complete' && typeof event.id === 'string' && uuid.test(event.id) &&
    typeof event.completedAt === 'string' && Number.isFinite(Date.parse(event.completedAt)) &&
    Array.isArray(event.threadIds) && event.threadIds.length > 0 &&
    event.threadIds.every(id => typeof id === 'string' && uuid.test(id)) &&
    new Set(event.threadIds).size === event.threadIds.length;
}

// Completions share the submission journal's exclusive slots so delivery and
// completion agree on which review was active. Thread events stay in place.
async function readCompletions(events) {
  const dir = path.join(path.dirname(events), 'submissions');
  const files = await directory(dir, false) ? await eventFiles(dir) : [];
  const reviews = [];
  const byThread = new Map();
  for (const [i, name] of files.entries()) {
    const file = path.join(dir, name);
    if (Number.parseInt(name, 10) !== i + 1) throw new Error('Missing review submission history before ' + file);
    const event = JSON.parse(await readRegular(file));
    if (event.type !== 'complete') continue;
    if (!isReviewCompletion(event)) throw new Error('Invalid review completion at ' + file);
    const { id, completedAt, threadIds } = event;
    const completedReview = { id, completedAt };
    for (const threadId of threadIds) {
      if (byThread.has(threadId)) throw new Error('Thread belongs to two completed reviews at ' + file);
      byThread.set(threadId, completedReview);
    }
    reviews.push({ id, completedAt, threadIds });
  }
  return { dir, sequence: files.length, reviews, byThread };
}

async function activeReviewId(root) {
  const events = await eventDirectory(root, false);
  if (!events) return null;
  return (await readCompletions(events)).reviews.at(-1)?.id ?? null;
}

async function readCompletedReviews(root) {
  const events = await eventDirectory(root, false);
  if (!events) return [];
  return (await readCompletions(events)).reviews.reverse();
}

async function savedSource(root, relativePath) {
  try {
    const file = await fs.realpath(path.join(root, relativePath));
    const relative = path.relative(root, file);
    if (relative === '..' || relative.startsWith('..' + path.sep) || path.isAbsolute(relative)) return;
    const bytes = await readRegular(file, null);
    if (!bytes) return;
    let encoding = 'utf-8';
    if (bytes[0] === 0xff && bytes[1] === 0xfe) encoding = 'utf-16le';
    if (bytes[0] === 0xfe && bytes[1] === 0xff) encoding = 'utf-16be';
    const source = new TextDecoder(encoding, { fatal: true }).decode(bytes);
    if (!source.includes('\0')) return source;
  } catch {
    // A removed, unreadable or binary file still has a reviewable original selection.
  }
}

function currentLocation(source, anchor) {
  if (source === undefined) return { kind: 'unavailable' };
  const { kind, range } = locateAnchor(source, anchor);
  return kind === 'outdated' ? { kind } : { kind, range };
}

async function loadActiveThreads(workspace, events, byThread) {
  const threads = [];
  for (const entry of await fs.readdir(events, { withFileTypes: true })) {
    if (!entry.isDirectory() || !uuid.test(entry.name) || byThread.has(entry.name)) continue;
    const dir = path.join(events, entry.name);
    const thread = await loadThread(dir, entry.name, await eventFiles(dir));
    if (thread) threads.push({ ...thread, threadUrl: threadUrl(workspace, thread.id) });
  }
  return threads.sort((a, b) => a.createdAt.localeCompare(b.createdAt) || a.id.localeCompare(b.id));
}

async function readThreads(root) {
  const events = await eventDirectory(root, false);
  if (!events) return [];
  const { byThread } = await readCompletions(events);
  const workspace = await canonicalPath(path.resolve(root));
  const threads = await loadActiveThreads(workspace, events, byThread);
  const byFile = new Map();
  for (const thread of threads) {
    if (!byFile.has(thread.path)) byFile.set(thread.path, []);
    byFile.get(thread.path).push(thread);
  }
  for (const [file, records] of byFile) {
    const source = await savedSource(workspace, file);
    for (const thread of records) thread.currentLocation = currentLocation(source, thread.anchor);
  }
  return threads;
}

async function completeReview(root, { expectedReviewId } = {}) {
  const events = await eventDirectory(root, false);
  if (!events) return null;
  const workspace = await canonicalPath(path.resolve(root));
  for (;;) {
    const { dir, sequence, reviews, byThread } = await readCompletions(events);
    const currentId = reviews.at(-1)?.id ?? null;
    if (expectedReviewId === undefined) expectedReviewId = currentId;
    if (currentId !== expectedReviewId) return null;
    const threads = await loadActiveThreads(workspace, events, byThread);
    if (!threads.length) return null;
    const review = { id: randomUUID(), completedAt: new Date().toISOString(), threadIds: threads.map(t => t.id) };
    await directory(dir, true);
    if (await publish(dir, sequence + 1, { type: 'complete', ...review })) {
      await refreshAfterCommit(root);
      return review;
    }
  }
}

async function ensureReviewFiles(root) {
  const events = await eventDirectory(root, false);
  if (!events) return [];
  const base = path.dirname(events);
  await installCli();
  let threads = await readThreads(root);
  for (;;) {
    await writeGenerated(path.join(base, 'review.md'), renderReview(threads), markdownMarker);
    // Another process can publish an event while this process builds the file.
    // Recheck after the atomic rename so a slower writer repairs a stale snapshot.
    const latest = await readThreads(root);
    if (threads.length === latest.length && threads.every((thread, i) =>
      thread.id === latest[i].id && thread.history.at(-1).id === latest[i].history.at(-1).id &&
      JSON.stringify(thread.currentLocation) === JSON.stringify(latest[i].currentLocation))) return latest;
    threads = latest;
  }
}

async function refreshAfterCommit(root) {
  try {
    await ensureReviewFiles(root);
  } catch (error) {
    // The event is already durable. Finish Review retries this projection before sending.
    process.emitWarning('Review saved. Could not refresh the review file: ' + error.message);
  }
}

// Publish a complete event into the next slot, exclusively. A competing writer
// can win the slot, but can never replace an existing event or expose a partial write.
async function publish(dir, sequence, event) {
  const temporary = path.join(dir, `.${event.id}.tmp`);
  const destination = path.join(dir, `${String(sequence).padStart(12, '0')}.json`);
  const handle = await fs.open(temporary, 'wx', 0o600);
  try {
    try {
      await handle.writeFile(JSON.stringify(event, null, 2) + '\n');
      await handle.sync();
    } finally {
      await handle.close();
    }
    try {
      await fs.link(temporary, destination);
      return true;
    } catch (err) {
      if (err.code === 'EEXIST') return false;
      throw err;
    }
  } finally {
    await fs.unlink(temporary);
  }
}

async function createThread(root, { path: file, anchor, author, body, actor = 'reviewer' }) {
  validateSelection(file, anchor);
  requireText(author, 'Author');
  requireActor(actor);
  requireText(body, 'Comment');
  const events = await eventDirectory(root, true);
  const id = randomUUID();
  const dir = path.join(events, id);
  await fs.mkdir(dir);
  await publish(dir, 1, {
    id: randomUUID(), type: 'created', createdAt: new Date().toISOString(), author, actor, path: file, anchor, body,
  });
  await refreshAfterCommit(root);
  return id;
}

async function threadDirectory(root, id) {
  const events = await eventDirectory(root, false);
  if (typeof id !== 'string' || !uuid.test(id) || !events) throw new Error(`Unknown thread: ${id}`);
  const dir = path.join(events, id);
  if (!(await directory(dir, false))) throw new Error(`Unknown thread: ${id}`);
  return dir;
}

async function readThread(root, id) {
  const dir = await threadDirectory(root, id);
  const { byThread } = await readCompletions(path.dirname(dir));
  return loadRecord(await canonicalPath(path.resolve(root)), dir, id, byThread.get(id));
}

async function loadRecord(workspace, dir, id, completedReview) {
  const thread = await loadThread(dir, id, await eventFiles(dir));
  if (!thread) throw new Error(`Unknown thread: ${id}`);
  thread.threadUrl = threadUrl(workspace, id);
  if (completedReview) thread.completedReview = completedReview;
  else thread.currentLocation = currentLocation(await savedSource(workspace, thread.path), thread.anchor);
  return thread;
}

async function readCompletedReview(root, id) {
  const events = await eventDirectory(root, false);
  const review = events && (await readCompletions(events)).reviews.find(review => review.id === id);
  if (!review) throw new Error('Unknown completed review: ' + id);
  const workspace = await canonicalPath(path.resolve(root));
  const completedReview = { id, completedAt: review.completedAt };
  const threads = [];
  for (const threadId of review.threadIds) {
    const dir = path.join(events, threadId);
    if (!await directory(dir, false)) throw new Error('Missing completed review thread: ' + threadId);
    threads.push(await loadRecord(workspace, dir, threadId, completedReview));
  }
  return { ...review, threads };
}

async function append(root, id, fields, requestedStatus, ifReviewerEvent) {
  requireText(fields.author, 'Author');
  requireActor(fields.actor);
  const dir = await threadDirectory(root, id);
  for (;;) {
    const { byThread } = await readCompletions(path.dirname(dir));
    if (byThread.has(id)) throw new Error('This thread belongs to a completed review and is read-only: ' + id);
    const files = await eventFiles(dir);
    const thread = await loadThread(dir, id, files);
    if (!thread) throw new Error(`Unknown thread: ${id}`);
    if (ifReviewerEvent !== undefined && latestReviewerEvent(thread)?.id !== ifReviewerEvent) {
      throw new Error('The reviewer update has changed. Read the current thread before resolving it.');
    }
    if (requestedStatus === thread.status) return;
    const sequence = Number.parseInt(files[files.length - 1], 10) + 1;
    const event = { id: randomUUID(), createdAt: new Date().toISOString(), ...fields };
    if (await publish(dir, sequence, event)) {
      await refreshAfterCommit(root);
      return;
    }
  }
}

async function reply(root, id, { author, body, actor = 'reviewer' }) {
  requireText(body, 'Reply');
  await append(root, id, { type: 'reply', author, actor, body });
}

async function setStatus(root, id, status, { author, actor = 'reviewer', ifReviewerEvent }) {
  if (status !== 'open' && status !== 'resolved') throw new Error(`Unknown review status: ${status}`);
  if (ifReviewerEvent !== undefined && (status !== 'resolved' || typeof ifReviewerEvent !== 'string' || !uuid.test(ifReviewerEvent))) {
    throw new Error('Conditional resolution requires a reviewer event ID.');
  }
  await append(root, id, { type: status === 'open' ? 'reopened' : 'resolved', author, actor }, status, ifReviewerEvent);
}

module.exports = {
  readThreads, readThread, createThread, reply, setStatus, ensureReviewFiles, latestReviewerEvent,
  activeReviewId, completeReview, readCompletedReview, readCompletedReviews, isReviewCompletion,
  files: { directory, eventDirectory, eventFiles, publish },
};

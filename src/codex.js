'use strict';

const { spawn } = require('node:child_process');
const fs = require('node:fs/promises');
const path = require('node:path');
const { createInterface } = require('node:readline');

const threadIdPattern = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i;
const sourceKinds = ['cli', 'vscode', 'appServer'];

function launch(args, cwd, options) {
  const executable = options.executable || 'codex';
  const child = (options.spawn || spawn)(executable, args, {
    cwd, shell: false, windowsHide: true, stdio: ['pipe', 'pipe', 'pipe'],
  });
  let stderr = '';
  let timedOut = false;
  child.stderr.setEncoding('utf8');
  child.stderr.on('data', chunk => { stderr = (stderr + chunk).slice(-4096); });
  // If the process exits during initialize, report its diagnostic from close.
  child.stdin.on('error', () => {});
  const timer = setTimeout(() => {
    timedOut = true;
    child.kill('SIGKILL');
  }, options.timeoutMs ?? 30000);
  const closed = new Promise(resolve => {
    let startError;
    child.once('error', error => { startError = error; });
    child.once('close', (code, signal) => {
      clearTimeout(timer);
      resolve({ code, signal, startError, timedOut, stderr: stderr.trim() });
    });
  });
  return { child, closed };
}

function processError(exit) {
  if (exit.startError?.code === 'ENOENT') {
    return new Error('Codex CLI was not found. Install Codex or set the path to its executable in LLM Review settings.');
  }
  return new Error(exit.startError?.message || (exit.timedOut && 'Codex timed out.') || exit.stderr ||
    (exit.signal ? 'Codex exited on ' + exit.signal + '.' : 'Codex exited with code ' + exit.code + '.'));
}

async function listForWorkspace(root, options, targetId) {
  const absolute = path.resolve(root);
  const canonical = await fs.realpath(absolute);
  const { child, closed } = launch(['app-server', '--listen', 'stdio://'], absolute, options);
  const output = createInterface({ input: child.stdout, crlfDelay: Infinity });
  const lines = output[Symbol.asyncIterator]();
  let nextId = 0;

  function send(message) {
    child.stdin.write(JSON.stringify(message) + '\n');
  }

  async function request(method, params) {
    const id = ++nextId;
    send({ id, method, params });
    for (;;) {
      const { value, done } = await lines.next();
      if (done) throw processError(await closed);
      const reply = JSON.parse(value);
      if (reply.id !== id || reply.method) continue;
      if (reply.error) throw new Error('Codex ' + method + ': ' + reply.error.message);
      return reply.result;
    }
  }

  try {
    await request('initialize', {
      clientInfo: { name: 'llm-review', title: 'LLM Review', version: require('../package.json').version },
      capabilities: null,
    });
    send({ method: 'initialized' });
    const params = {
      cwd: absolute === canonical ? absolute : [absolute, canonical],
      archived: false, sourceKinds, modelProviders: [], sortKey: 'updated_at', limit: 50,
    };
    if (targetId) params.includedThreadIds = [targetId];
    const sessions = new Map();
    const cursors = new Set();
    do {
      const page = await request('thread/list', params);
      if (!Array.isArray(page?.data)) throw new Error('Codex returned an invalid session list.');
      for (const thread of page.data) {
        if (!threadIdPattern.test(thread.id) || (targetId && targetId !== thread.id) ||
            thread.parentThreadId || thread.ephemeral || !sourceKinds.includes(thread.source) ||
            typeof thread.cwd !== 'string' || !path.isAbsolute(thread.cwd)) continue;
        const location = await fs.realpath(thread.cwd).catch(() => undefined);
        if (location !== canonical) continue;
        sessions.set(thread.id, {
          id: thread.id, name: thread.name, preview: thread.preview, updatedAt: thread.updatedAt * 1000,
        });
      }
      if (!page.nextCursor) break;
      if (typeof page.nextCursor !== 'string' || cursors.has(page.nextCursor)) {
        throw new Error('Codex returned an invalid session cursor.');
      }
      params.cursor = page.nextCursor;
      cursors.add(params.cursor);
    } while (true);
    return [...sessions.values()];
  } finally {
    output.close();
    child.stdin.end();
    child.kill();
    await closed;
  }
}

function discoverSessions(root, options = {}) {
  return listForWorkspace(root, options);
}

async function deliverReview(root, threadId, prompt, options = {}) {
  if (typeof threadId !== 'string' || !threadIdPattern.test(threadId)) throw new Error('Expected a Codex thread UUID.');
  if (typeof prompt !== 'string' || !prompt.trim()) throw new Error('The review message is empty.');
  const available = await listForWorkspace(root, options, threadId);
  if (options.beforeQueue) await options.beforeQueue();
  if (!available.length) {
    const error = new Error('The selected Codex session is no longer available for this worktree.');
    error.code = 'CODEX_THREAD_UNAVAILABLE';
    throw error;
  }

  // The queue preserves the session's model and approval settings. --resume asks
  // Codex to wake a saved session and respects the system's existing writer lock.
  const { child, closed } = launch(['queue', '--thread', threadId, '--resume', '--message', prompt], root, options);
  child.stdin.end();
  let stdout = '';
  child.stdout.setEncoding('utf8');
  child.stdout.on('data', chunk => { stdout = (stdout + chunk).slice(-4096); });
  const exit = await closed;
  if (exit.code !== 0 || exit.signal || exit.startError) {
    const error = processError(exit);
    // Only a known failure before enqueue is safe to retry automatically. The
    // daemon may have accepted the message before the CLI lost its receipt.
    const rejected = exit.code === 2 || /no active session found matching|thread not found|does not support thread\/queue\/add/i.test(exit.stderr);
    if (!exit.startError && !rejected) {
      error.deliveryUncertain = true;
    }
    throw error;
  }
  // Codex deliberately returns success if queueing succeeds but resume fails.
  // Preserve that warning so retrying the wake does not enqueue a second review.
  const warning = (exit.stderr + '\n' + stdout).split(/\r?\n/)
    .find(line => /warning.*(?:queue|resume)/i.test(line));
  return warning ? { warning: warning.trim() } : {};
}

module.exports = { discoverSessions, deliverReview };

'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const { randomUUID } = require('node:crypto');
const { threadUrl } = require('../src/review-file');
const { completeReview, createThread, setStatus } = require('../src/store');
const { createThreadNavigation, parseThreadUri } = require('../src/thread-links');
const { useTemporaryReviewHome } = require('./review-home');

useTemporaryReviewHome();

const seed = {
  path: 'sample.js', author: 'Reviewer', body: 'Use the configured mode.',
  anchor: { start: { line: 0, character: 0 }, end: { line: 0, character: 1 }, text: 'x', before: '', after: '' },
};

// Model the components passed by VS Code after its single URI decoding step.
function uriFor(root, id) {
  const url = new URL(threadUrl(root, id));
  return { authority: url.host, path: url.pathname, query: decodeURIComponent(url.search.slice(1)), fragment: '' };
}

function makeSession(root) {
  return {
    folder: { uri: { fsPath: root } }, items: new Map(), shown: [],
    run: action => action(),
    applyRecord(record) { this.items.set(record.id, record); },
    reveal(item) { this.shown.push(item); },
  };
}

async function tempRoot(t) {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'llm-review-link-'));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  return root;
}

test('links preserve literal URI delimiters in worktree names and reject malformed routes', () => {
  const id = randomUUID();
  const root = path.resolve('café + %2F &id=' + randomUUID() + ' (#)');
  const uri = uriFor(root, id);
  assert.deepEqual(parseThreadUri(uri), { root, id });
  for (const invalid of [
    { authority: 'other.extension' }, { path: '/other' }, { fragment: 'extra' },
    { query: 'workspace=relative&id=' + id }, { query: 'workspace=' + root + '&id=arbitrary' },
    { query: uri.query + '&extra=yes' }, { query: 'workspace=' + root + '\0&id=' + id },
  ]) {
    assert.throws(() => parseThreadUri({ ...uri, ...invalid }), /Invalid review thread link/);
  }
});

test('reveals the exact resolved thread in the matching folder of a multi-root workspace', async t => {
  const temporary = await tempRoot(t);
  const first = makeSession(temporary);
  const second = makeSession(path.join(temporary, 'other folder'));
  await fs.mkdir(second.folder.uri.fsPath);
  const id = await createThread(second.folder.uri.fsPath, seed);
  await createThread(second.folder.uri.fsPath, seed);
  await setStatus(second.folder.uri.fsPath, id, 'resolved', { author: 'LLM' });
  const links = createThreadNavigation({
    sessions: [first, second], storagePath: path.join(temporary, 'storage'),
    openFolder: () => assert.fail('folder already open'),
  });
  await links.open(uriFor(second.folder.uri.fsPath, id));
  assert.deepEqual(first.shown, []);
  assert.deepEqual(second.shown.map(record => [record.id, record.status]), [[id, 'resolved']]);
});

test('opens a closed worktree and delivers its thread once across window activation and refocus', async t => {
  const temporary = await tempRoot(t);
  const root = path.join(temporary, 'closed + %2F &id= (#)');
  const storagePath = path.join(temporary, 'storage');
  await fs.mkdir(root);
  const id = await createThread(root, seed);
  const newFolders = [];
  const nav = createThreadNavigation({ sessions: [], storagePath, openFolder: folder => newFolders.push(folder) });
  await nav.open(uriFor(root, id));
  assert.deepEqual(newFolders, [await fs.realpath(root)]);
  const other = makeSession(temporary);
  await nav.resume(other);
  assert.deepEqual(other.shown, []);
  const opened = makeSession(root);
  const anotherWindow = makeSession(root);
  const newNav = createThreadNavigation({ sessions: [opened], storagePath });
  await Promise.all([newNav.resume(opened), nav.resume(anotherWindow)]);
  await newNav.resume(opened);
  assert.deepEqual([...opened.shown, ...anotherWindow.shown].map(record => record.id), [id]);
  assert.deepEqual(await fs.readdir(path.join(storagePath, 'open-thread')), []);
});

test('a link from a completed review opens its transcript without restoring editor comments', async t => {
  const root = await tempRoot(t);
  const id = await createThread(root, seed);
  const link = uriFor(root, id);
  const completed = await completeReview(root);
  const next = await createThread(root, seed);
  const session = makeSession(root);
  const opened = [];
  session.showHistory = (review, threadId) => opened.push([review.id, threadId]);
  const nav = createThreadNavigation({ sessions: [session], storagePath: path.join(root, 'storage') });
  await nav.open(link);
  assert.deepEqual(opened, [[completed.id, id]]);
  assert.equal(session.items.size, 0);
  assert.deepEqual(session.shown, []);
  await nav.open(uriFor(root, next));
  assert.deepEqual(session.shown.map(record => record.id), [next]);
});

test('unavailable and unknown targets never open a folder or initialize review data', async t => {
  const root = await tempRoot(t);
  const links = createThreadNavigation({
    sessions: [], storagePath: path.join(root, 'storage'), openFolder: () => assert.fail('unexpected folder open'),
  });
  await assert.rejects(links.open(uriFor(path.join(root, 'missing'), randomUUID())), /worktree is unavailable/);
  await assert.rejects(links.open(uriFor(root, randomUUID())), /Unknown thread/);
  assert.deepEqual(await fs.readdir(root), []);
});

test('a rejected open request cannot reveal itself later and unmatched remote windows stay in place', async t => {
  const root = await tempRoot(t);
  const id = await createThread(root, seed);
  const uri = uriFor(root, id);
  const storagePath = path.join(root, 'storage');
  const session = makeSession(root);
  const links = createThreadNavigation({
    sessions: [], storagePath, openFolder: async () => { throw new Error('Could not open window'); },
  });
  await assert.rejects(links.open(uri), /Could not open window/);
  await links.resume(session);
  assert.deepEqual(session.shown, []);
  const remoteSessions = [];
  const remoteLinks = createThreadNavigation({
    sessions: remoteSessions, storagePath, remote: 'ssh-remote', openFolder: () => assert.fail('remote folder open'),
  });
  await assert.rejects(remoteLinks.open(uri), /Open the linked worktree in its VS Code window/);
  remoteSessions.push(session);
  await remoteLinks.open(uri);
  assert.deepEqual(session.shown.map(record => record.id), [id]);
});

'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const { promisify } = require('node:util');
const execFile = promisify(require('node:child_process').execFile);
const store = require('../src/store');
const { reviewDirectory } = require('../src/storage-paths');
const { getBinding, setBinding, beginSubmission, finishSubmission, confirmReceipt } = require('../src/submissions');
const { useTemporaryReviewHome } = require('./review-home');

useTemporaryReviewHome();

const session = '019ade62-c1b1-722a-8d9e-3bd51d9c1108';
const alternate = '019ade62-b716-75b8-b990-c6b9088e50ac';

async function workspace(t) {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'llm-review-submit-'));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  return root;
}

function open(root, body = 'Explain the fallback.') {
  return store.createThread(root, {
    path: 'src/mode.js', author: 'Reviewer', body,
    anchor: { start: { line: 0, character: 4 }, end: { line: 0, character: 5 }, text: 'x', before: 'let ', after: ' = 1;' },
  });
}

test('bindings and delivery checkpoints belong to a single worktree and destination', async t => {
  const root = await workspace(t);
  const other = await workspace(t);
  assert.equal(await getBinding(root), null);
  await setBinding(root, null);
  assert.deepEqual(await fs.readdir(root), []);
  await setBinding(root, session);
  await open(root);
  assert.equal(await getBinding(root), session);
  assert.equal(await getBinding(other), null);
  await assert.rejects(beginSubmission(root, alternate), /session changed/);
  const first = await beginSubmission(root, session);
  await finishSubmission(root, first.attemptId, 'sent');
  await setBinding(root, alternate);
  let second = await beginSubmission(root, alternate);
  await finishSubmission(root, second.attemptId, 'failed');
  second = await beginSubmission(root, alternate);
  assert.equal(second.status, 'ready');
  await finishSubmission(root, second.attemptId, 'sent');
  await setBinding(root, session);
  assert.equal((await beginSubmission(root, session)).status, 'empty');
  await setBinding(root, null);
  assert.equal(await getBinding(root), null);
  assert.deepEqual(await fs.readdir(root), []);
});

test('concurrent finishes claim one immutable batch and send only new reviewer changes next time', async t => {
  const root = await workspace(t);
  const id = await open(root);
  const resolved = await open(root, 'Already handled.');
  await store.setStatus(root, resolved, 'resolved', { author: 'Reviewer' });
  await setBinding(root, session);
  const attempts = await Promise.all(Array.from({ length: 8 }, () => beginSubmission(root, session)));
  assert.equal(attempts.filter(a => a.status === 'ready').length, 1);
  assert.equal(attempts.filter(a => a.status === 'busy').length, 7);
  const sent = attempts.find(a => a.status === 'ready');
  await assert.rejects(setBinding(root, alternate), /already sending/);
  assert.equal(path.dirname(sent.reviewPath), path.join(await reviewDirectory(root), 'submissions'));
  const readBatch = () => fs.readFile(sent.reviewPath, 'utf8');
  const snapshot = await readBatch();
  assert.match(snapshot, /Explain the fallback/);
  assert.doesNotMatch(snapshot, /Already handled/);
  const live = await store.readThread(root, id);
  assert.ok(snapshot.includes(`[Open thread in VS Code](${live.threadUrl})`));
  assert.equal(new URL(live.threadUrl).searchParams.get('id'), id);
  assert.equal(new URL(live.threadUrl).searchParams.get('workspace'), await fs.realpath(root));
  assert.deepEqual(sent.entries.map(e => e.threadId), [id]);
  assert.equal(sent.entries[0].throughEventId, (await store.readThread(root, id)).history[0].id);
  await finishSubmission(root, sent.attemptId, 'sent');
  await store.reply(root, id, { author: 'Custom bot', actor: 'agent', body: 'Does this only apply to old rows?' });
  assert.equal((await beginSubmission(root, session)).status, 'empty');
  await store.setStatus(root, id, 'resolved', { author: 'Custom bot', actor: 'agent' });
  await store.setStatus(root, id, 'open', { author: 'Custom bot', actor: 'agent' });
  assert.equal((await beginSubmission(root, session)).status, 'empty');
  await store.reply(root, id, { author: 'LLM', actor: 'reviewer', body: 'Yes, old rows only.' });
  const followUp = await beginSubmission(root, session);
  assert.deepEqual(followUp.entries.map(e => e.threadId), [id]);
  assert.match(await fs.readFile(followUp.reviewPath, 'utf8'), /Yes, old rows only/);
  assert.equal(await readBatch(), snapshot);
  await finishSubmission(root, followUp.attemptId, 'sent');
  await store.setStatus(root, resolved, 'open', { author: 'Reviewer' });
  assert.deepEqual((await beginSubmission(root, session)).entries.map(e => e.threadId), [resolved]);
});

test('an interrupted sender requires an explicit retry of its frozen snapshot', async t => {
  const root = await workspace(t);
  await fs.mkdir(path.join(root, 'src'));
  const file = path.join(root, 'src/mode.js');
  await fs.writeFile(file, '// first\nlet x = 1;');
  const id = await open(root);
  await setBinding(root, session);
  const run = "require(process.argv[1]).beginSubmission(process.argv[2], process.argv[3]).then(r => console.log(JSON.stringify(r)))";
  const child = await execFile(process.execPath, ['-e', run, require.resolve('../src/submissions'), root, session]);
  const original = JSON.parse(child.stdout);
  const uncertain = await beginSubmission(root, session);
  assert.deepEqual(uncertain, { status: 'uncertain', attemptId: original.attemptId });
  await store.reply(root, id, { author: 'Reviewer', body: 'A separate follow-up question.' });
  await fs.writeFile(file, '// more work\n// first\nlet x = 1;');
  const retry = await beginSubmission(root, session, { retryAttemptId: uncertain.attemptId });
  assert.deepEqual(retry.entries, original.entries);
  const readBatch = attempt => fs.readFile(attempt.reviewPath, 'utf8');
  assert.equal(await readBatch(retry), await readBatch(original));
  assert.match(await readBatch(retry), /src\/mode\.js:2:5–2:6/);
  assert.doesNotMatch(await readBatch(retry), /separate follow-up/);
  assert.equal((await beginSubmission(root, session, { retryAttemptId: original.attemptId })).status, 'busy');
  await finishSubmission(root, retry.attemptId, 'failed');
  assert.deepEqual(await beginSubmission(root, session), uncertain);
  const another = await beginSubmission(root, session, { retryAttemptId: original.attemptId });
  await finishSubmission(root, another.attemptId, 'uncertain');
  assert.deepEqual(await beginSubmission(root, session), { status: 'uncertain', attemptId: another.attemptId });
  const accepted = await beginSubmission(root, session, { retryAttemptId: another.attemptId });
  await finishSubmission(root, accepted.attemptId, 'sent');
  const latest = await beginSubmission(root, session);
  assert.match(await readBatch(latest), /src\/mode\.js:3:5–3:6/);
  assert.match(await readBatch(latest), /separate follow-up/);
});

test('legacy submission bindings, receipts and frozen snapshots survive migration', async t => {
  const source = await workspace(t);
  const id = await open(source);
  await setBinding(source, session);
  const sent = await beginSubmission(source, session);
  await finishSubmission(source, sent.attemptId, 'sent');

  const root = await workspace(t);
  const legacy = path.join(root, '.llm-review');
  await fs.mkdir(legacy);
  await fs.writeFile(path.join(legacy, '.gitignore'), '*\n');
  const from = await reviewDirectory(source);
  for (const subdir of ['events', 'submissions']) {
    await fs.cp(path.join(from, subdir), path.join(legacy, subdir), { recursive: true });
  }
  const oldSnapshot = '# Code review\n\nRun node .llm-review/cli.js show ' + id + '\n';
  const snapshotName = sent.attemptId + '.md';
  await fs.writeFile(path.join(legacy, 'submissions', snapshotName), oldSnapshot);

  assert.equal(await getBinding(root), session);
  assert.equal((await beginSubmission(root, session)).status, 'empty');
  const submissions = path.join(await reviewDirectory(root), 'submissions');
  assert.equal(await fs.readFile(path.join(submissions, snapshotName), 'utf8'), oldSnapshot);
  await store.reply(root, id, { author: 'Reviewer', body: 'One more question.' });
  const followUp = await beginSubmission(root, session);
  assert.equal(path.dirname(followUp.reviewPath), submissions);
  assert.match(await fs.readFile(followUp.reviewPath, 'utf8'), /One more question/);
});

test('submission state rejects symlinked directories and journal records', { skip: process.platform === 'win32' }, async t => {
  const root = await workspace(t);
  const other = await workspace(t);
  await open(root);
  const dir = path.join(await reviewDirectory(root), 'submissions');
  await fs.symlink(other, dir);
  await assert.rejects(setBinding(root, session), /Expected a review directory/);
  assert.deepEqual(await fs.readdir(other), []);
  await fs.unlink(dir);
  await setBinding(root, session);
  const first = path.join(dir, '000000000001.json');
  const outside = path.join(other, 'journal.json');
  await fs.rename(first, outside);
  await fs.symlink(outside, first);
  await assert.rejects(getBinding(root), /Expected a review event file/);
});

test('a reviewer can confirm a matching uncertain receipt once while later feedback stays pending', async t => {
  const root = await workspace(t);
  const id = await open(root);
  await setBinding(root, session);
  const first = await beginSubmission(root, session);
  assert.equal(await confirmReceipt(root, session, first.attemptId), false, 'delivery is still in progress');
  await finishSubmission(root, first.attemptId, 'uncertain');
  await setBinding(root, alternate);
  assert.equal(await confirmReceipt(root, session, first.attemptId), false, 'binding changed');
  await setBinding(root, session);
  assert.equal(await confirmReceipt(root, session, id), false, 'wrong attempt');
  await store.reply(root, id, { author: 'Reviewer', body: 'Follow up when confirmed.' });
  const results = await Promise.all([confirmReceipt(root, session, first.attemptId), confirmReceipt(root, session, first.attemptId)]);
  assert.deepEqual(results.sort(), [false, true]);
  const next = await beginSubmission(root, session);
  assert.notEqual(next.entries[0].reviewerEventId, first.entries[0].reviewerEventId);
  assert.match(await fs.readFile(next.reviewPath, 'utf8'), /Follow up when confirmed/);
});

test('review completion retires pending submissions and keeps late receipts with the original review', async t => {
  const root = await workspace(t);
  const old = await open(root, 'Feedback from the original review.');
  await setBinding(root, session, null);
  const first = await beginSubmission(root, session, { reviewId: null });
  await finishSubmission(root, first.attemptId, 'uncertain');
  const retry = await beginSubmission(root, session, { retryAttemptId: first.attemptId });
  const snapshot = await fs.readFile(first.reviewPath, 'utf8');
  const completed = await store.completeReview(root);
  assert.equal((await store.readThread(root, old)).completedReview.id, completed.id);
  assert.equal(await getBinding(root), null);
  await assert.rejects(getBinding(root, null), { code: 'REVIEW_COMPLETED' });
  await assert.rejects(setBinding(root, alternate, null), { code: 'REVIEW_COMPLETED' });
  await assert.rejects(beginSubmission(root, session, { reviewId: null }), { code: 'REVIEW_COMPLETED' });
  assert.deepEqual(await beginSubmission(root, session, { retryAttemptId: first.attemptId }), { status: 'completed' });
  assert.deepEqual(await beginSubmission(root, session, { retryAttemptId: retry.attemptId }), { status: 'completed' });

  const fresh = await open(root, 'Feedback from the new review.');
  await setBinding(root, session, completed.id);
  const next = await beginSubmission(root, session, { reviewId: completed.id });
  assert.deepEqual(next.entries.map(entry => entry.threadId), [fresh]);
  assert.doesNotMatch(await fs.readFile(next.reviewPath, 'utf8'), /original review/);
  assert.equal(await confirmReceipt(root, session, first.attemptId), false);
  await finishSubmission(root, first.attemptId, 'sent');
  assert.deepEqual(await beginSubmission(root, session), { status: 'busy', attemptId: next.attemptId });
  assert.equal(await fs.readFile(first.reviewPath, 'utf8'), snapshot);
  const dir = path.dirname(first.reviewPath);
  const last = (await fs.readdir(dir)).filter(name => name.endsWith('.json')).sort().at(-1);
  const receipt = JSON.parse(await fs.readFile(path.join(dir, last), 'utf8'));
  assert.deepEqual([receipt.attemptId, receipt.sessionId, receipt.result], [first.attemptId, session, 'sent']);
  await finishSubmission(root, retry.attemptId, 'failed');
  await finishSubmission(root, next.attemptId, 'sent');
  assert.deepEqual(await beginSubmission(root, session), { status: 'empty' });
});

test('a submission losing its journal slot to completion cannot claim the new review', async t => {
  const root = await workspace(t);
  await open(root);
  await setBinding(root, session);
  const publish = store.files.publish;
  t.mock.method(store.files, 'publish', async (dir, sequence, event) => {
    if (event.type === 'begin') {
      const completed = await store.completeReview(root);
      assert.ok(completed);
      await open(root, 'Please review the new work.');
      await setBinding(root, session, completed.id);
    }
    return publish(dir, sequence, event);
  });
  await assert.rejects(beginSubmission(root, session), { code: 'REVIEW_COMPLETED' });
  const directory = path.join(await reviewDirectory(root), 'submissions');
  assert.ok((await fs.readdir(directory)).every(name => !name.endsWith('.md')));
});

test('journal rejects malformed bindings, attempts, receipts, and event ID paths', async t => {
  const root = await workspace(t);
  await assert.rejects(setBinding(root, 'codex'), /UUID/);
  await setBinding(root, session);
  await open(root);
  const claim = await beginSubmission(root, session);
  await finishSubmission(root, claim.attemptId, 'sent');
  const dir = path.join(await reviewDirectory(root), 'submissions');
  for (const [name, changes] of [
    ['000000000001.json', [{ id: '../../a' }, { sessionId: 'fake' }, { type: 'unknown' }]],
    ['000000000002.json', [{ sessionId: null }, { entries: [{ threadId: '../outside' }] }, { pid: -1 }, { retryOf: 'bogus' }]],
    ['000000000003.json', [{ result: 'maybe' }, { attemptId: '../../a' }]],
  ]) {
    const file = path.join(dir, name);
    const text = await fs.readFile(file, 'utf8');
    const valid = JSON.parse(text);
    for (const change of changes) {
      await fs.writeFile(file, JSON.stringify({ ...valid, ...change }));
      await assert.rejects(getBinding(root), /Invalid review submission history/);
    }
    await fs.writeFile(file, text);
  }
  assert.equal(await getBinding(root), session);
});

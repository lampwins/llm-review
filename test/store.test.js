'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const { randomUUID } = require('node:crypto');
const { spawnSync } = require('node:child_process');
const {
  readThreads, readThread, createThread, reply, setStatus, ensureReviewFiles,
  completeReview, activeReviewId, readCompletedReviews, readCompletedReview,
} = require('../src/store');
const { renderReview } = require('../src/review-file');
const { captureAnchor } = require('../src/anchors');
const { reviewDirectory, reviewHome } = require('../src/storage-paths');
const { useTemporaryReviewHome } = require('./review-home');

useTemporaryReviewHome();

const seed = {
  path: 'src/a.js', author: 'Reviewer', body: 'Check the boundary here.',
  anchor: { start: { line: 0, character: 4 }, end: { line: 0, character: 5 }, text: 'x', before: 'let ', after: ' = 1;' },
};
const cli = path.resolve(__dirname, '../bin/llm-review.js');

async function workspace(t) {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'llm-review-test-'));
  t.after(() => fs.rm(dir, { recursive: true, force: true }));
  return dir;
}

test('reads have no side effects and reviews are isolated to their worktrees', async t => {
  const left = await workspace(t);
  const right = await workspace(t);
  assert.deepEqual(await readThreads(left), []);
  assert.deepEqual(await fs.readdir(left), []);
  await assert.rejects(fs.stat(reviewHome()), { code: 'ENOENT' });
  const id = await createThread(left, seed);
  assert.deepEqual(await fs.readdir(left), []);
  const directory = await reviewDirectory(left);
  assert.equal(path.dirname(directory), path.join(reviewHome(), 'worktrees'));
  assert.equal(JSON.parse(await fs.readFile(path.join(directory, 'workspace.json'))).root, await fs.realpath(left));
  const [thread] = await readThreads(left);
  assert.equal(thread.id, id);
  assert.equal(thread.path, seed.path);
  assert.deepEqual(thread.anchor, seed.anchor);
  assert.equal(thread.status, 'open');
  assert.deepEqual(await readThreads(right), []);
  await assert.rejects(reply(right, id, { author: 'LLM', body: 'Hello' }), /Unknown thread/);
  assert.deepEqual(await fs.readdir(right), []);
});

test('completes open and resolved threads together, retains conversations and starts a clean review', async t => {
  const root = await workspace(t);
  const other = await workspace(t);
  assert.equal(await activeReviewId(root), null);
  assert.equal(await completeReview(root), null);
  assert.deepEqual(await readCompletedReviews(root), []);
  await assert.rejects(fs.stat(reviewHome()), { code: 'ENOENT' });
  const unchanged = await createThread(other, seed);
  const open = await createThread(root, seed);
  const resolved = await createThread(root, { ...seed, body: 'Fixed before completion.' });
  await reply(root, open, { author: 'LLM', body: 'Which default?' });
  await setStatus(root, resolved, 'resolved', { author: 'Reviewer' });
  const before = await readThreads(root);

  const first = await completeReview(root, { expectedReviewId: null });
  assert.deepEqual(new Set(first.threadIds), new Set([open, resolved]));
  assert.equal(await activeReviewId(root), first.id);
  assert.deepEqual(await ensureReviewFiles(root), []);
  const markdown = path.join(await reviewDirectory(root), 'review.md');
  assert.doesNotMatch(await fs.readFile(markdown, 'utf8'), /Which default\?|Fixed before completion/);
  assert.deepEqual((await readThreads(other)).map(t => t.id), [unchanged]);
  assert.deepEqual(await readCompletedReviews(other), []);

  const completedReview = { id: first.id, completedAt: first.completedAt };
  const expected = before.map(({ currentLocation, ...record }) => ({ ...record, completedReview }));
  assert.deepEqual((await readCompletedReview(root, first.id)).threads, expected);
  assert.deepEqual(await readThread(root, open), expected.find(t => t.id === open));
  await assert.rejects(reply(root, open, { author: 'LLM', body: 'Late reply.' }), /completed review/);
  await assert.rejects(setStatus(root, resolved, 'open', { author: 'Reviewer' }), /completed review/);
  assert.equal(await completeReview(root), null);

  const next = await createThread(root, { ...seed, body: 'New work.' });
  assert.deepEqual((await readThreads(root)).map(t => t.id), [next]);
  assert.match(await fs.readFile(markdown, 'utf8'), /New work\./);
  assert.equal(await completeReview(root, { expectedReviewId: null }), null);
  const second = await completeReview(root, { expectedReviewId: first.id });
  assert.deepEqual(second.threadIds, [next]);
  assert.deepEqual(await readCompletedReviews(root), [second, first]);
});

test('a concurrent completion cannot close the next review', async t => {
  const root = await workspace(t);
  const previous = await createThread(root, seed);
  const slot = path.join(await reviewDirectory(root), 'submissions', '000000000001.json');
  const link = fs.link;
  let interrupted = false;
  let winner;
  let next;
  t.mock.method(fs, 'link', async (from, to) => {
    if (!interrupted && to === slot) {
      interrupted = true;
      winner = await completeReview(root);
      next = await createThread(root, { ...seed, body: 'Do this next.' });
    }
    return link(from, to);
  });
  assert.equal(await completeReview(root), null);
  assert.deepEqual(winner.threadIds, [previous]);
  assert.deepEqual((await readThreads(root)).map(t => t.id), [next]);
  assert.deepEqual(await readCompletedReviews(root), [winner]);
});

test('a thread posted after a completion collects its members stays in the next review', async t => {
  const root = await workspace(t);
  const previous = await createThread(root, seed);
  const base = await reviewDirectory(root);
  const slot = path.join(base, 'submissions', '000000000001.json');
  const link = fs.link;
  let next;
  t.mock.method(fs, 'link', async (from, to) => {
    if (to === slot) next = await createThread(root, { ...seed, body: 'Next review only.' });
    return link(from, to);
  });
  const completed = await completeReview(root);
  assert.deepEqual(completed.threadIds, [previous]);
  assert.deepEqual((await readThreads(root)).map(t => t.id), [next]);
  const markdown = await fs.readFile(path.join(base, 'review.md'), 'utf8');
  assert.ok(markdown.includes(next));
  assert.ok(!markdown.includes(previous));
});

test('aliases share a review and a replacement worktree does not inherit archived threads', async t => {
  const root = await workspace(t);
  const replacement = await workspace(t);
  const id = await createThread(root, seed);
  const base = await reviewDirectory(root);
  if (process.platform !== 'win32') {
    const alias = path.join(await workspace(t), 'alias');
    await fs.symlink(root, alias);
    assert.equal(await reviewDirectory(alias), base);
    assert.deepEqual(await readThreads(alias), await readThreads(root));
  }
  await fs.rmdir(root);
  const archived = spawnSync(process.execPath, [cli, '--workspace', root, 'show', id, '--json'], { encoding: 'utf8' });
  assert.equal(archived.status, 0, archived.stderr);
  assert.equal(JSON.parse(archived.stdout).messages[0].body, seed.body);
  await assert.rejects(fs.stat(root), { code: 'ENOENT' });

  await fs.rename(replacement, root);
  assert.deepEqual(await readThreads(root), []);
  const newId = await createThread(root, { ...seed, body: 'A different checkout.' });
  const newBase = await reviewDirectory(root);
  assert.notEqual(newBase, base);
  assert.deepEqual((await readThreads(root)).map(thread => thread.id), [newId]);
  assert.ok((await fs.readFile(path.join(base, 'review.md'), 'utf8')).includes(id));
  await fs.rmdir(root);
  await assert.rejects(readThreads(root), error => /Multiple archived worktrees/.test(error.message) &&
    error.message.includes(base) && error.message.includes(newBase));
});

test('imports legacy events once and preserves existing IDs, history and user files', async t => {
  const root = await workspace(t);
  const legacy = path.join(root, '.llm-review');
  const id = randomUUID();
  const sequence = path.join(legacy, 'events', id);
  await fs.mkdir(sequence, { recursive: true });
  const createdAt = new Date().toISOString();
  const events = [
    { ...seed, type: 'created', id: randomUUID(), createdAt },
    { type: 'reply', id: randomUUID(), createdAt, author: 'LLM', actor: 'agent', body: 'Done.' },
    { type: 'resolved', id: randomUUID(), createdAt, author: 'Reviewer' },
  ];
  for (const [i, event] of events.entries()) {
    await fs.writeFile(path.join(sequence, String(i + 1).padStart(12, '0') + '.json'), JSON.stringify(event));
  }
  await fs.writeFile(path.join(legacy, 'cli.js'), 'custom helper');
  await fs.writeFile(path.join(legacy, 'review.md'), 'notes from the reviewer');
  await fs.writeFile(path.join(sequence, '.interrupted.tmp'), '{');

  const [[thread]] = await Promise.all([ensureReviewFiles(root), ensureReviewFiles(root)]);
  assert.equal(thread.id, id);
  assert.equal(thread.status, 'resolved');
  assert.deepEqual(thread.history.map(event => event.id), events.map(event => event.id));
  const imported = path.join(await reviewDirectory(root), 'events', id);
  assert.deepEqual((await fs.readdir(imported)).sort(), ['000000000001.json', '000000000002.json', '000000000003.json']);
  await setStatus(root, id, 'open', { author: 'Reviewer' });
  assert.equal((await readThreads(root))[0].status, 'open');
  assert.deepEqual((await fs.readdir(sequence)).sort(),
    ['.interrupted.tmp', '000000000001.json', '000000000002.json', '000000000003.json']);
  assert.equal(await fs.readFile(path.join(legacy, 'cli.js'), 'utf8'), 'custom helper');
  assert.equal(await fs.readFile(path.join(legacy, 'review.md'), 'utf8'), 'notes from the reviewer');
});

test('preserves concurrent replies, orders status changes and retains history after reopening', async t => {
  const root = await workspace(t);
  const id = await createThread(root, seed);
  const contents = Array.from({ length: 12 }, (_, i) => `Response ${i}\n第二行`);
  await Promise.all(contents.map(body => reply(root, id, { author: 'LLM', body })));
  await Promise.all(Array.from({ length: 4 }, () => setStatus(root, id, 'resolved', { author: 'LLM' })));
  await setStatus(root, id, 'open', { author: 'Reviewer' });
  await reply(root, id, { author: 'Reviewer', body: 'Try again.' });
  const [thread] = await readThreads(root);
  assert.equal(thread.status, 'open');
  assert.deepEqual(new Set(thread.messages.slice(1, -1).map(message => message.body)), new Set(contents));
  assert.equal(thread.messages.length, contents.length + 2);
  assert.deepEqual(thread.history.slice(-3).map(e => [e.type, e.author]), [
    ['resolved', 'LLM'], ['reopened', 'Reviewer'], ['reply', 'Reviewer'],
  ]);
  assert.equal(new Set(thread.history.map(e => e.id)).size, thread.history.length);
});

test('ignores incomplete publications and preserves existing Git ignore rules', async t => {
  const root = await workspace(t);
  await fs.mkdir(path.join(root, '.llm-review'));
  const ignore = path.join(root, '.llm-review/.gitignore');
  await fs.writeFile(ignore, 'events/\n');
  const id = await createThread(root, seed);
  const dir = path.join(await reviewDirectory(root), 'events', id);
  await fs.writeFile(path.join(dir, '.interrupted.tmp'), '{"id"');
  await reply(root, id, { author: 'LLM', body: 'This looks correct.' });
  const [thread] = await readThreads(root);
  assert.equal(thread.messages.length, 2);
  assert.equal(await fs.readFile(ignore, 'utf8'), 'events/\n');
});

test('checks selections and safe paths for new and persisted threads', async t => {
  const root = await workspace(t);
  for (const file of ['../other', '/tmp/a', 'src/../../a', 'C:\\file.ts', 'C:relative', '']) {
    await assert.rejects(createThread(root, { ...seed, path: file }), /workspace-relative/);
  }
  await assert.rejects(createThread(root, { ...seed, anchor: { ...seed.anchor, before: {} } }), /selection/);
  await assert.rejects(createThread(root, { ...seed, body: '  \n' }), /contain text/);
  const id = await createThread(root, seed);
  const first = path.join(await reviewDirectory(root), 'events', id, '000000000001.json');
  const event = JSON.parse(await fs.readFile(first, 'utf8'));
  await fs.writeFile(first, JSON.stringify({ ...event, path: '../outside' }));
  await assert.rejects(readThreads(root), /Cannot read review event.*workspace-relative/);
  await assert.rejects(setStatus(root, '../escape', 'open', { author: 'Reviewer' }), /Unknown thread/);
});

test('validates optional anchor metadata on disk before returning threads', async t => {
  const root = await workspace(t);
  const id = await createThread(root, seed);
  const file = path.join(await reviewDirectory(root), 'events', id, '000000000001.json');
  const event = JSON.parse(await fs.readFile(file, 'utf8'));
  for (const extra of [
    { windows: null }, { windows: [null] }, { windows: [[0]] }, { windows: [[0, 1, 2]] },
    { windows: [[-1, 0]] }, { windows: [[0, 0.5]] }, { windows: [[5, 0]] },
    { windows: [[0, 6]] }, { gitRef: 0 }, { sourceDigest: {} },
    { flankLengths: 3 }, { flankLengths: [] }, { flankLengths: [4, 0] }, { flankLengths: [7, 1] },
  ]) {
    await fs.writeFile(file, JSON.stringify({ ...event, anchor: { ...seed.anchor, ...extra } }));
    await assert.rejects(readThreads(root), /Invalid review selection/);
  }
  const anchor = { ...seed.anchor, windows: [[4, 5], [0, 0]], gitRef: '', sourceDigest: 'digest' };
  await fs.writeFile(file, JSON.stringify({ ...event, anchor }));
  assert.deepEqual((await readThreads(root))[0].anchor, anchor);
});

test('rejects preexisting links out of the review store', { skip: process.platform === 'win32' }, async t => {
  const root = await workspace(t);
  const outside = await workspace(t);
  const legacy = path.join(root, '.llm-review');
  await fs.symlink(outside, legacy);
  await assert.rejects(createThread(root, seed), /Expected a review directory/);
  await fs.unlink(legacy);
  await fs.mkdir(legacy);
  await fs.symlink(outside, path.join(legacy, 'events'));
  await assert.rejects(createThread(root, seed), /Expected a review directory/);
  await fs.unlink(path.join(legacy, 'events'));
  const home = reviewHome();
  await fs.symlink(outside, home);
  await assert.rejects(createThread(root, seed), /Expected a review directory/);
  await fs.unlink(home);
  const id = await createThread(root, seed);
  const events = path.join(await reviewDirectory(root), 'events');
  const original = path.join(home, 'saved-events');
  await fs.rename(events, original);
  await fs.symlink(outside, events);
  await assert.rejects(createThread(root, seed), /Expected a review directory/);
  assert.deepEqual(await fs.readdir(outside), []);
  await fs.unlink(events);
  await fs.rename(original, events);
  const thread = path.join(events, id);
  await fs.symlink(path.join(thread, '000000000001.json'), path.join(thread, '000000000002.json'));
  await assert.rejects(readThreads(root), /Expected a review event file/);
  await fs.rename(thread, path.join(outside, id));
  await fs.symlink(path.join(outside, id), thread);
  await assert.rejects(reply(root, id, { author: 'LLM', body: 'Hello' }), /Expected a review directory/);
});

test('CLI reads and replies through closing and reopening a thread', async t => {
  const root = await workspace(t);
  const id = await createThread(root, seed);
  function run(args, input) {
    return spawnSync(process.execPath, [cli, '--workspace', root, ...args], { encoding: 'utf8', input });
  }
  function ok(args, input) {
    const result = run(args, input);
    assert.equal(result.status, 0, result.stderr);
    return result.stdout;
  }
  assert.match(ok(['list']), /Check the boundary here\./);
  assert.match(ok(['show', id]), /src\/a\.js:1:5–1:6/);
  ok(['reply', id, '--stdin'], 'Why is this value\nzero?');
  ok(['reply', id, '--author', 'Reviewer', '--body', 'Legacy data.']);
  ok(['resolve', id]);
  assert.deepEqual(JSON.parse(ok(['list', '--json'])), []);
  const [resolved] = JSON.parse(ok(['list', '--all', '--json']));
  assert.equal(resolved.status, 'resolved');
  assert.equal(new URL(resolved.threadUrl).searchParams.get('id'), id);
  assert.ok(ok(['show', id]).includes(resolved.threadUrl));
  ok(['reopen', id, '--author', 'Reviewer']);
  const shown = JSON.parse(ok(['show', id, '--json']));
  assert.equal(shown.threadUrl, resolved.threadUrl);
  assert.deepEqual(shown.messages.map(m => m.body), [seed.body, 'Why is this value\nzero?', 'Legacy data.']);
  assert.deepEqual(shown.history.map(e => e.type), ['created', 'reply', 'reply', 'resolved', 'reopened']);
  assert.match(ok(['show', id]), /Reviewer reopened/);
  assert.notEqual(run(['reply', id, '--body', 'bad', '--stdin'], 'extra').status, 0);
  assert.notEqual(run(['list', '--stdin']).status, 0);
  assert.notEqual(run(['show', 'wrong']).status, 0);
  for (const [gitRef, expected] of [['', 'index'], ['HEAD', 'HEAD']]) {
    const gitId = await createThread(root, { ...seed, anchor: { ...seed.anchor, gitRef } });
    assert.ok(ok(['show', gitId]).includes(`[Git: ${expected}]`));
  }
});

test('the installed CLI and review file follow selected characters in the saved worktree', async t => {
  const root = await workspace(t);
  const file = 'example.js';
  const filename = path.join(root, file);
  const original = 'let value = "🍊";\nrun(value);\n';
  const anchor = captureAnchor(original, { start: { line: 0, character: 13 }, end: { line: 0, character: 15 } });
  await fs.writeFile(filename, original);
  const id = await createThread(root, { ...seed, path: file, anchor });
  const before = await readThread(root, id);
  assert.deepEqual(before.currentLocation, { kind: 'exact', range: { start: anchor.start, end: anchor.end } });
  const cli = path.join(reviewHome(), 'cli.js');
  const run = (...args) => {
    const result = spawnSync(process.execPath, [cli, ...args], { cwd: root, encoding: 'utf8' });
    assert.equal(result.status, 0, result.stderr);
    return result.stdout;
  };
  await fs.writeFile(filename, '\uFEFF// prepended\r\n' + original.replaceAll('\n', '\r\n'));
  const moved = JSON.parse(run('show', id, '--json'));
  assert.deepEqual(moved.anchor, before.anchor);
  assert.deepEqual(moved.history, before.history);
  assert.equal(moved.threadUrl, before.threadUrl);
  assert.deepEqual(moved.currentLocation, {
    kind: 'moved', range: { start: { line: 1, character: 13 }, end: { line: 1, character: 15 } },
  });
  assert.deepEqual(JSON.parse(run('list', '--json'))[0].currentLocation, moved.currentLocation);
  assert.match(run('list'), /example\.js:2:14–2:16/);
  const markdown = await fs.readFile(JSON.parse(run('locate', '--json')).reviewFile, 'utf8');
  for (const text of [markdown, run('show', id)]) {
    assert.match(text, /Location in the saved worktree[\s\S]+example\.js:2:14–2:16/);
    assert.match(text, /Original selection[\s\S]+example\.js:1:14–1:16/);
  }
  await fs.writeFile(filename, '// prepended\n' + original.replace('🍊', 'apricot'));
  assert.deepEqual(JSON.parse(run('show', id, '--json')).currentLocation, {
    kind: 'modified', range: { start: { line: 1, character: 13 }, end: { line: 1, character: 20 } },
  });
  assert.match(run('list'), /example\.js:2:14–2:21 \(selection edited\)/);
  await fs.writeFile(filename, 'another file entirely\n');
  assert.deepEqual(JSON.parse(run('show', id, '--json')).currentLocation, { kind: 'outdated' });
  assert.doesNotMatch(run('list'), /example\.js:\d/);
  const archived = await completeReview(root);
  assert.equal(JSON.parse(run('show', id, '--json')).currentLocation, undefined);
  assert.doesNotMatch(run('history', archived.id), /Location in the saved worktree/);
});

test('unreadable source locations retain the thread without exposing an unrelated range', async t => {
  const root = await workspace(t);
  const file = path.join(root, 'sample');
  const id = await createThread(root, { ...seed, path: 'sample' });
  const unavailable = async () => assert.deepEqual((await readThread(root, id)).currentLocation, { kind: 'unavailable' });
  await unavailable();
  await fs.writeFile(file, Buffer.from('let x = 1;\0bin'));
  await unavailable();
  await fs.writeFile(file, Buffer.from([0xff, 0x90]));
  await unavailable();
  await fs.unlink(file);
  await fs.mkdir(file);
  await unavailable();
  if (process.platform !== 'win32') {
    const outside = path.join(await workspace(t), 'source.txt');
    await fs.writeFile(outside, 'let x = 1;');
    await fs.rmdir(file);
    await fs.symlink(outside, file);
    await unavailable();
  }
});

test('uses the personal CLI and existing review history after a worktree directory is moved', async t => {
  const root = await workspace(t);
  await fs.writeFile(path.join(root, 'package.json'), '{"type":"module"}');
  const quote = 'first line\n```\nlast line';
  const multiline = { ...seed.anchor, start: { line: 7, character: 3 }, end: { line: 9, character: 9 }, text: quote };
  const id = await createThread(root, { ...seed, anchor: multiline });
  const file = path.join(await reviewDirectory(root), 'review.md');
  const markdown = await fs.readFile(file, 'utf8');
  assert.ok(markdown.includes(id));
  assert.ok(markdown.includes('src/a.js:8:4–10:10'));
  assert.ok(markdown.includes('````\n' + quote + '\n````'));
  assert.ok(markdown.includes(seed.body));
  const target = path.join(await workspace(t), 'moved + (unbalanced & # %2F café');
  await fs.rename(root, target);
  const program = path.join(reviewHome(), 'cli.js');
  function local(...args) {
    const result = spawnSync(process.execPath, [program, '--workspace', target, ...args], { cwd: os.tmpdir(), encoding: 'utf8' });
    assert.equal(result.status, 0, result.stderr);
    return result.stdout;
  }
  const [moved] = JSON.parse(local('list', '--json'));
  assert.equal(moved.id, id);
  const url = new URL(moved.threadUrl);
  assert.equal(url.protocol, 'vscode:');
  const { publisher, name } = require('../package.json');
  assert.equal(url.host, publisher + '.' + name);
  assert.equal(url.pathname, '/thread');
  assert.equal(url.searchParams.get('workspace'), await fs.realpath(target));
  assert.equal(url.searchParams.get('id'), id);
  assert.doesNotMatch(moved.threadUrl, /[() +#]/);
  local('reply', id, '--author', 'Assistant', '--body', 'Which case should I change?');
  const movedFile = path.join(await reviewDirectory(target), 'review.md');
  assert.equal(movedFile, file);
  const movedMarkdown = await fs.readFile(movedFile, 'utf8');
  assert.match(movedMarkdown, /Which case should I change\?/);
  assert.ok(movedMarkdown.includes(`[Open thread in VS Code](${moved.threadUrl})`));
  local('resolve', id);
  assert.match(await fs.readFile(movedFile, 'utf8'), /No open review threads/);
  local('reopen', id);
  assert.match(await fs.readFile(movedFile, 'utf8'), /LLM reopened/);
  const [thread] = await readThreads(target);
  assert.deepEqual(thread.history.map(e => e.actor), ['reviewer', 'agent', 'agent', 'agent']);
  assert.deepEqual(thread.messages.map(m => m.actor), ['reviewer', 'agent']);
});

test('restores review files for existing stores and preserves unrelated workspace files', async t => {
  const root = await workspace(t);
  assert.deepEqual(await ensureReviewFiles(root), []);
  assert.deepEqual(await fs.readdir(root), []);
  const id = await createThread(root, seed);
  const base = await reviewDirectory(root);
  const eventFile = path.join(base, 'events', id, '000000000001.json');
  const legacy = JSON.parse(await fs.readFile(eventFile, 'utf8'));
  delete legacy.actor;
  const original = JSON.stringify(legacy);
  await fs.writeFile(eventFile, original);
  const helper = path.join(reviewHome(), 'cli.js');
  await fs.unlink(helper);
  const md = path.join(base, 'review.md');
  await fs.unlink(md);
  const [thread] = await ensureReviewFiles(root);
  assert.ok(!('actor' in thread.history[0]));
  assert.equal(await fs.readFile(eventFile, 'utf8'), original);
  assert.ok((await fs.readFile(md, 'utf8')).includes(seed.body));
  assert.ok((await fs.stat(helper)).isFile());
  await fs.writeFile(md, 'Other hand-written document.');
  await assert.rejects(ensureReviewFiles(root), /file already exists/);
  assert.equal(await fs.readFile(md, 'utf8'), 'Other hand-written document.');
});

test('parallel CLI replies converge on a single complete Markdown review', async t => {
  const root = await workspace(t);
  const ids = await Promise.all([createThread(root, seed), createThread(root, seed)]);
  const program = path.join(reviewHome(), 'cli.js');
  const run = require('node:util').promisify(require('node:child_process').execFile);
  await Promise.all(Array.from({ length: 8 }, (_, i) =>
    run(process.execPath, [program, 'reply', ids[i % 2], '--body', 'Simultaneous reply ' + i], { cwd: root })));
  const records = await readThreads(root);
  const markdown = await fs.readFile(path.join(await reviewDirectory(root), 'review.md'), 'utf8');
  assert.equal(markdown, renderReview(records));
  for (let i = 0; i < 8; i++) assert.ok(markdown.includes('Simultaneous reply ' + i));
});

test('materialization rejects linked output files', { skip: process.platform === 'win32' }, async t => {
  const root = await workspace(t);
  const outside = await workspace(t);
  await createThread(root, seed);
  const base = await reviewDirectory(root);
  const sentinel = path.join(outside, 'target');
  await fs.writeFile(sentinel, 'outside');
  for (const dest of [path.join(base, 'review.md'), path.join(reviewHome(), 'cli.js')]) {
    await fs.unlink(dest);
    await fs.symlink(sentinel, dest);
    await assert.rejects(ensureReviewFiles(root), /Expected a regular file/);
    assert.equal(await fs.readFile(sentinel, 'utf8'), 'outside');
    await fs.unlink(dest);
    await ensureReviewFiles(root);
  }
});

test('conditional resolution retries against newer reviewer input and accepts agent-only replies', async t => {
  const root = await workspace(t);
  const id = await createThread(root, seed);
  const first = (await readThreads(root))[0].history[0].id;
  const base = await reviewDirectory(root);
  const slot = path.join(base, 'events', id, '000000000002.json');
  const link = fs.link;
  let interrupted = false;
  t.mock.method(fs, 'link', async (from, to) => {
    if (!interrupted && to === slot) {
      interrupted = true;
      await reply(root, id, { author: 'Reviewer', body: 'Please address this case too.' });
    }
    return link(from, to);
  });
  await assert.rejects(setStatus(root, id, 'resolved', { author: 'LLM', actor: 'agent', ifReviewerEvent: first }),
    /reviewer update has changed/);
  const [current] = await readThreads(root);
  assert.equal(current.status, 'open');
  assert.deepEqual(current.history.map(e => e.type), ['created', 'reply']);
  const update = current.history[1].id;
  const markdown = await fs.readFile(path.join(base, 'review.md'), 'utf8');
  assert.ok(markdown.includes(`resolve ${id} --if-reviewer-event ${update}`));
  assert.ok(!markdown.includes(`--if-reviewer-event ${first}`));
  const program = path.join(reviewHome(), 'cli.js');
  const stale = spawnSync(process.execPath, [program, 'resolve', id, '--if-reviewer-event', first], { cwd: root, encoding: 'utf8' });
  assert.equal(stale.status, 1);
  assert.match(stale.stderr, /reviewer update has changed/);
  await reply(root, id, { author: 'LLM', actor: 'agent', body: 'Fixed both cases.' });
  const resolved = spawnSync(process.execPath, [program, 'resolve', id, '--if-reviewer-event', update], { cwd: root, encoding: 'utf8' });
  assert.equal(resolved.status, 0, resolved.stderr);
  await setStatus(root, id, 'open', { author: 'Reviewer' });
  await assert.rejects(setStatus(root, id, 'resolved', { author: 'LLM', actor: 'agent', ifReviewerEvent: update }),
    /reviewer update has changed/);
});

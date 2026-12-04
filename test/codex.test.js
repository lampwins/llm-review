'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { spawn } = require('node:child_process');
const fs = require('node:fs/promises');
const path = require('node:path');
const os = require('node:os');
const { discoverSessions, deliverReview } = require('../src/codex');
const { reviewDirectory, reviewHome } = require('../src/storage-paths');
const { useTemporaryReviewHome } = require('./review-home');

useTemporaryReviewHome();

const threadId = '01234567-1234-7abc-8123-112233445566';
const otherId = '01234567-1234-7abc-8123-112233445577';

async function fixture(t, setup = () => ({})) {
  const temporary = await fs.mkdtemp(path.join(os.tmpdir(), 'codex-review-'));
  const root = path.join(temporary, 'worktree with spaces');
  const other = path.join(temporary, 'sibling');
  const log = path.join(temporary, 'calls.jsonl');
  await Promise.all([fs.mkdir(root), fs.mkdir(other), fs.writeFile(log, '')]);
  t.after(() => fs.rm(temporary, { recursive: true, force: true }));
  const record = { id: threadId, source: 'cli', cwd: root, name: 'Implement change', preview: 'First prompt', updatedAt: 1710000000 };
  const config = { pages: [[record]], ...setup({ root, other, record }) };
  const stub = `
    const fs = require('node:fs');
    const { createInterface } = require('node:readline');
    const argv = process.argv.slice(1);
    const config = JSON.parse(process.env.LLM_REVIEW_CODEX_FIXTURE);
    const write = value => fs.appendFileSync(process.env.LLM_REVIEW_CODEX_LOG, JSON.stringify(value) + '\\n');
    write({ argv, cwd: process.cwd() });
    if (argv[0] === 'app-server') {
      createInterface({ input: process.stdin }).on('line', line => {
        const message = JSON.parse(line);
        write(message);
        if (message.method === 'initialize') console.log(JSON.stringify({ id: message.id, result: {} }));
        if (message.method === 'thread/list') {
          const index = Number(message.params.cursor ?? 0);
          const result = { data: config.pages[index], nextCursor: index + 1 < config.pages.length ? String(index + 1) : null };
          console.log(JSON.stringify({ method: 'unrelated/event', params: {} }));
          console.log(JSON.stringify(config.listError ? { id: message.id, error: { message: config.listError } }
            : { id: message.id, result }));
        }
      });
    } else if (argv[0] === 'queue') {
      if (config.warning) console.error(config.warning);
      if (config.err) {
        console.error(config.err);
        process.exitCode = 1;
      } else {
        console.log('Queued message for thread ' + argv[2]);
      }
    } else { process.exitCode = 2; }
  `;
  const options = {
    executable: '/custom/codex',
    spawn(executable, args, spawnOptions) {
      assert.equal(executable, '/custom/codex');
      assert.equal(spawnOptions.shell, false);
      return spawn(process.execPath, ['-e', stub, '--', ...args], {
        ...spawnOptions,
        env: { ...process.env, LLM_REVIEW_CODEX_FIXTURE: JSON.stringify(config), LLM_REVIEW_CODEX_LOG: log },
      });
    },
  };
  const calls = async () => (await fs.readFile(log, 'utf8')).trim().split('\n').filter(Boolean).map(line => JSON.parse(line));
  return { root, options, calls };
}

test('lists all pages and restricts restored sessions to the worktree and interactive source', async t => {
  const { root, options, calls } = await fixture(t, ({ other, record }) => ({
    pages: [
      [record, { ...record, id: otherId, cwd: other }],
      [{ ...record, id: otherId, parentThreadId: threadId }, { ...record, id: otherId, source: { subAgent: 'review' } },
        { ...record, id: otherId, source: 'vscode', name: 'Another session' }],
    ],
  }));
  const sessions = await discoverSessions(root, options);
  assert.deepEqual(sessions.map(s => [s.id, s.name, s.updatedAt]), [
    [threadId, 'Implement change', 1710000000000], [otherId, 'Another session', 1710000000000],
  ]);
  const list = (await calls()).filter(m => m.method === 'thread/list');
  assert.deepEqual(list.map(m => m.params.cursor), [undefined, '1']);
  assert.equal(list[0].params.archived, false);
  assert.ok([list[0].params.cwd].flat().includes(root));
});

test('delivers a single message by UUID using the worktree and reports a queued resume warning', async t => {
  const warning = 'Warning: message was queued, but could not resume thread ' + threadId;
  const { root, options, calls } = await fixture(t, () => ({ warning }));
  const prompt = "Read the submitted review\nand reply with 'your finding'.";
  assert.deepEqual(await deliverReview(root, threadId, prompt, options), { warning });
  const events = await calls();
  assert.deepEqual(events.find(e => e.method === 'thread/list').params.includedThreadIds, [threadId]);
  assert.deepEqual(events.filter(e => e.argv?.[0] === 'queue').map(e => e.argv), [
    ['queue', '--thread', threadId, '--resume', '--message', prompt],
  ]);
});

test('a saved binding that now points to a sibling worktree never receives the review', async t => {
  const { root, options, calls } = await fixture(t, ({ other, record }) => ({
    pages: [[{ ...record, cwd: other }, { ...record, id: otherId }]],
  }));
  await assert.rejects(deliverReview(root, threadId, 'Review', options), { code: 'CODEX_THREAD_UNAVAILABLE' });
  await assert.rejects(deliverReview(root, '--last', 'Review', options), /UUID/);
  assert.equal((await calls()).filter(e => e.argv?.[0] === 'queue').length, 0);
});

test('confirmed queue success, rejected discovery and lost acknowledgement have distinct outcomes', async t => {
  const ok = await fixture(t);
  assert.deepEqual(await deliverReview(ok.root, threadId, 'Review', ok.options), {});
  const rejected = await fixture(t, () => ({ listError: 'permission denied' }));
  await assert.rejects(deliverReview(rejected.root, threadId, 'Review', rejected.options), /permission denied/);
  const lost = await fixture(t, () => ({ err: 'connection closed before reply' }));
  await assert.rejects(deliverReview(lost.root, threadId, 'Review', lost.options), { deliveryUncertain: true });
  assert.equal((await lost.calls()).filter(e => e.argv?.[0] === 'queue').length, 1);
});

test('Finish Review queues each reviewer update once and points Codex to its immutable snapshot', async t => {
  const { execFile } = require('node:child_process');
  const run = require('node:util').promisify(execFile);
  const { createThread, reply } = require('../src/store');
  const { setBinding } = require('../src/submissions');
  const { submitReview } = require('../src/finish-review');
  const { root, options, calls } = await fixture(t);
  const reviewId = await createThread(root, {
    path: 'test.js', anchor: { start: { line: 0, character: 0 }, end: { line: 0, character: 3 },
      text: 'run', before: '', after: '()' }, author: 'Reviewer', body: 'Should this operation be retried?',
  });
  await setBinding(root, threadId);
  const submit = () => submitReview(root, threadId, options);
  assert.equal((await submit()).status, 'sent');
  assert.equal((await submit()).status, 'empty');
  const directory = await reviewDirectory(root);
  await run(process.execPath, [path.join(reviewHome(), 'cli.js'), 'reply', reviewId, '--body', 'How many retries?'], { cwd: root });
  assert.match(await fs.readFile(path.join(directory, 'review.md'), 'utf8'), /How many retries\?/);
  assert.equal((await submit()).status, 'empty');
  await reply(root, reviewId, { author: 'Reviewer', body: 'Use three attempts.' });
  assert.equal((await submit()).status, 'sent');
  const queues = (await calls()).filter(e => e.argv?.[0] === 'queue');
  assert.equal(queues.length, 2);
  const snapshots = [];
  for (const { argv } of queues) {
    const prompt = argv[argv.indexOf('--message') + 1];
    const file = JSON.parse(prompt.split('\n')[1]);
    assert.equal(path.dirname(file), path.join(directory, 'submissions'));
    assert.doesNotMatch(prompt, /node \.llm-review\/cli\.js/);
    assert.match(prompt, /Skip threads with a completedReview or resolved status/);
    snapshots.push(await fs.readFile(file, 'utf8'));
  }
  assert.deepEqual(await fs.readdir(root), []);
  assert.match(snapshots[0], /Should this operation be retried\?/);
  assert.doesNotMatch(snapshots[0], /How many retries|Use three attempts/);
  assert.match(snapshots[1], /How many retries\?/);
  assert.match(snapshots[1], /Use three attempts/);
});

test('a review completed during session discovery never enters the Codex queue', async t => {
  const { createThread, completeReview } = require('../src/store');
  const { setBinding } = require('../src/submissions');
  const { submitReview } = require('../src/finish-review');
  const { root, options, calls } = await fixture(t);
  await createThread(root, {
    path: 'test.js', anchor: { start: { line: 0, character: 0 }, end: { line: 0, character: 1 },
      text: 'x', before: '', after: '' }, author: 'Reviewer', body: 'Close this review.',
  });
  await setBinding(root, threadId);
  let started;
  const discovery = new Promise(resolve => { started = resolve; });
  const submission = submitReview(root, threadId, {
    ...options,
    spawn(executable, args, spawnOptions) {
      const child = options.spawn(executable, args, spawnOptions);
      if (args[0] === 'app-server') {
        child.stdin.cork();
        started(child.stdin);
      }
      return child;
    },
  });
  const input = await discovery;
  try {
    await completeReview(root);
  } finally {
    input.uncork();
  }
  assert.deepEqual(await submission, { status: 'completed' });
  assert.deepEqual(await submitReview(root, threadId, { ...options, reviewId: null }), { status: 'completed' });
  assert.deepEqual((await calls()).filter(e => e.argv?.[0] === 'queue'), []);
});

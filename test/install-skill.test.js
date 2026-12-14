'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const { promisify } = require('node:util');
const execFile = promisify(require('node:child_process').execFile);
const { installSkill } = require('../src/install-skill');
const { createThread, completeReview } = require('../src/store');

async function temporaryProfile(t) {
  const homeDir = await fs.mkdtemp(path.join(os.tmpdir(), 'review skill profile-'));
  const previousHome = process.env.LLM_REVIEW_HOME;
  delete process.env.LLM_REVIEW_HOME;
  t.after(() => {
    if (previousHome === undefined) delete process.env.LLM_REVIEW_HOME;
    else process.env.LLM_REVIEW_HOME = previousHome;
  });
  t.after(() => fs.rm(homeDir, { recursive: true, force: true }));
  return homeDir;
}

test('concurrent installs publish an identical bundled skill and preserve user edits on a later install', async t => {
  const homeDir = await temporaryProfile(t);
  const file = path.join(homeDir, '.agents', 'skills', 'review-followup', 'SKILL.md');
  const bundled = await fs.readFile(path.join(__dirname, '../skills/review-followup/SKILL.md'), 'utf8');
  const installed = await Promise.all(Array.from({ length: 4 }, () => installSkill(undefined, { homeDir })));
  assert.deepEqual(installed, Array(4).fill(file));
  assert.equal(await fs.readFile(file, 'utf8'), bundled);
  assert.ok((await fs.stat(path.join(homeDir, '.llm-review', 'cli.js'))).isFile());
  assert.deepEqual(await fs.readdir(path.dirname(file)), ['SKILL.md']);
  await fs.writeFile(file, 'Local customization');
  await assert.rejects(installSkill('codex', { homeDir }), /already exists/);
  assert.equal(await fs.readFile(file, 'utf8'), 'Local customization');
});

test('installs Claude Code skills in the selected user profile', async t => {
  const homeDir = await temporaryProfile(t);
  const claudeConfigDir = path.join(homeDir, 'Claude Work');
  const suffix = path.join('skills', 'review-followup', 'SKILL.md');
  assert.equal(await installSkill('claude', { homeDir, claudeConfigDir: '' }), path.join(homeDir, '.claude', suffix));
  assert.equal(await installSkill('claude', { homeDir, claudeConfigDir }), path.join(claudeConfigDir, suffix));
  await assert.rejects(installSkill('invalid', { homeDir }), /Usage/);
});

test('upgrades earlier released skills and preserves a customized copy', async t => {
  const homeDir = await temporaryProfile(t);
  const current = await fs.readFile(path.join(__dirname, '../skills/review-followup/SKILL.md'), 'utf8');

  const file = path.join(homeDir, '.agents', 'skills', 'review-followup', 'SKILL.md');
  await fs.mkdir(path.dirname(file), { recursive: true });
  for (const version of ['0.3.0', '0.4.0', '0.6.0', '0.7.0']) {
    const previous = await fs.readFile(path.join(__dirname, 'fixtures', `skill-${version}.md`), 'utf8');
    assert.notEqual(current, previous);
    await fs.writeFile(file, previous);
    await Promise.all([installSkill('codex', { homeDir }), installSkill('codex', { homeDir })]);
    assert.equal(await fs.readFile(file, 'utf8'), current);
    const customized = previous + '\nAlso include ticket IDs.\n';
    await fs.writeFile(file, customized);
    await assert.rejects(installSkill('codex', { homeDir }), /already exists/);
    assert.equal(await fs.readFile(file, 'utf8'), customized);
  }
});

test('installed personal CLI can find and address a non-Git review from a subdirectory', async t => {
  const homeDir = await temporaryProfile(t);
  const base = path.join(homeDir, 'personal review data');
  process.env.LLM_REVIEW_HOME = base;
  await installSkill('codex', { homeDir });
  const cli = path.join(base, 'cli.js');
  const workspace = path.join(homeDir, 'reviewed folder');
  const cwd = path.join(workspace, 'src');
  await fs.mkdir(cwd, { recursive: true });
  const id = await createThread(workspace, {
    path: 'sample.js', author: 'Reviewer', body: 'Please explain.',
    anchor: { start: { line: 0, character: 0 }, end: { line: 0, character: 1 }, text: 'a', before: '', after: '' },
  });
  const run = async (...args) => (await execFile(process.execPath, [cli, ...args], { cwd })).stdout;
  const { workspace: found, reviewFile } = JSON.parse(await run('locate', '--json'));
  assert.equal(found, await fs.realpath(workspace));
  assert.ok((await fs.readFile(reviewFile, 'utf8')).includes(id));
  await run('reply', id, '--body', 'The configuration sets this value.');
  await run('resolve', id);
  assert.equal(JSON.parse(await run('show', id, '--json')).status, 'resolved');
  assert.deepEqual(await fs.readdir(workspace), ['src']);

  await fs.writeFile(path.join(cwd, '.git'), 'gitdir: /another/worktree');
  assert.deepEqual(JSON.parse(await run('list', '--json')), []);
  await assert.rejects(run('locate', '--json'), /No saved review/);
  assert.equal(JSON.parse(await run('--workspace', workspace, 'show', id, '--json')).status, 'resolved');
});

test('personal CLI keeps completed conversations in history and starts the next review with new threads', async t => {
  const homeDir = await temporaryProfile(t);
  process.env.LLM_REVIEW_HOME = path.join(homeDir, 'review data');
  await installSkill('codex', { homeDir });
  const cli = path.join(process.env.LLM_REVIEW_HOME, 'cli.js');
  const workspace = path.join(homeDir, 'worktree');
  await fs.mkdir(workspace);
  const run = async (...args) => (await execFile(process.execPath, [cli, ...args], { cwd: workspace })).stdout;
  const json = async (...args) => JSON.parse(await run(...args, '--json'));
  const create = body => createThread(workspace, {
    path: 'code.js', author: 'Reviewer', body,
    anchor: { start: { line: 1, character: 1 }, end: { line: 1, character: 5 }, text: 'name', before: '', after: '' },
  });
  assert.deepEqual(await json('history'), []);
  const first = await create('What sets this name?');
  const second = await create('Check the fallback.');
  await run('reply', first, '--body', 'The caller supplies it.');
  await run('resolve', first);
  await run('reopen', first);
  await run('resolve', second);
  const completed = await completeReview(workspace);
  const current = await create('A new round of work.');

  assert.deepEqual((await json('list', '--all')).map(thread => thread.id), [current]);
  const [summary] = await json('history');
  assert.equal(summary.id, completed.id);
  assert.equal(summary.completedAt, completed.completedAt);
  assert.deepEqual(new Set(summary.threadIds), new Set([first, second]));
  const archived = await json('history', summary.id);
  const saved = await json('show', first);
  assert.deepEqual(archived.threads.find(thread => thread.id === first), saved);
  assert.equal(saved.completedReview.id, summary.id);
  assert.equal(saved.status, 'open');
  assert.deepEqual(saved.history.map(event => event.type), ['created', 'reply', 'resolved', 'reopened']);
  assert.match(await run('show', second), /Completed review/);
  const transcript = await run('history', summary.id);
  for (const text of [first, second, summary.completedAt, 'Open at completion', 'Resolved at completion',
    'code.js:2:2', 'name', 'What sets this name?', 'The caller supplies it.', 'LLM reopened']) {
    assert.ok(transcript.includes(text), text);
  }
  assert.ok(!transcript.includes(current));
  await assert.rejects(run('reply', first, '--body', 'Late reply.'), /completed review/i);
  assert.deepEqual(await json('show', first), saved);
});

test('an existing linked skill directory is preserved', { skip: process.platform === 'win32' }, async t => {
  const homeDir = await temporaryProfile(t);
  const skills = path.join(homeDir, '.agents', 'skills');
  const other = path.join(homeDir, 'another directory');
  await fs.mkdir(skills, { recursive: true });
  await fs.mkdir(other);
  await fs.symlink(other, path.join(skills, 'review-followup'));
  await assert.rejects(installSkill('codex', { homeDir }), /skill directory/);
  assert.deepEqual(await fs.readdir(other), []);
});

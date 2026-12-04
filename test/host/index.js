'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const path = require('node:path');
const { promisify } = require('node:util');
const execFile = promisify(require('node:child_process').execFile);

async function until(check, message) {
  const deadline = Date.now() + 12_000;
  while (!check()) {
    if (Date.now() >= deadline) throw new Error(message);
    await new Promise(resolve => setTimeout(resolve, 100));
  }
}

async function exercise(vscode, workspace, node) {
  const { extensionId } = require('../../src/review-file');
  const extension = vscode.extensions.getExtension(extensionId);
  assert.ok(extension, 'extension discovered');
  await extension.activate();
  const cli = async (...args) => {
    const file = path.join(process.env.LLM_REVIEW_HOME, 'cli.js');
    const result = await execFile(node, [file, ...args], { cwd: workspace });
    return result.stdout;
  };
  const command = (name, ...args) => vscode.commands.executeCommand('llmReview.' + name, ...args);
  const doc = await vscode.workspace.openTextDocument(vscode.Uri.file(path.join(workspace, 'sample.js')));
  const editor = await vscode.window.showTextDocument(doc);
  assert.ok(await editor.edit(edit => edit.replace(new vscode.Range(0, 14, 0, 21), 'custom')));
  assert.ok(doc.isDirty, 'review is started on an unsaved edit');
  editor.selection = new vscode.Selection(0, 14, 0, 20);
  const draft = await command('addComment');
  assert.ok(draft.range.isEqual(editor.selection));
  await assert.rejects(command('post', { thread: draft, text: ' \t ' }), /Write a comment before posting/);
  await assert.rejects(fs.stat(path.join(workspace, '.llm-review')), { code: 'ENOENT' });
  const opening = 'Why choose <mode> & *fallback*?\nKeep [default](mode) literal.';
  const resolvedPreview = '<p><span style="color:var(--vscode-charts-green);">✓ Resolved</span> · ' +
    'Why choose &lt;mode&gt; &amp; *fallback*?<br>Keep [default](mode) literal.</p>';
  const thread = await command('post', { thread: draft, text: opening });
  assert.strictEqual(thread, draft);
  assert.equal(thread.comments[0].body, opening);
  const [record] = JSON.parse(await cli('list', '--json'));
  const { parseThreadUri } = require(path.join(extension.extensionPath, 'src', 'thread-links'));
  const { threadUrl } = require(path.join(extension.extensionPath, 'src', 'review-file'));
  assert.equal(vscode.Uri.parse(record.threadUrl).authority, extension.id);
  assert.deepEqual(parseThreadUri(vscode.Uri.parse(record.threadUrl)), { root: await fs.realpath(workspace), id: record.id });
  const unusualPath = path.join(workspace, 'paths + &id= %2F #()');
  assert.deepEqual(parseThreadUri(vscode.Uri.parse(threadUrl(unusualPath, record.id))), { root: unusualPath, id: record.id });
  assert.equal(record.anchor.text, 'custom');
  assert.equal(record.path, 'sample.js');
  assert.equal(record.messages[0].body, opening);
  const review = await command('openReviewFile');
  const { reviewFile } = JSON.parse(await cli('locate', '--json'));
  assert.equal(review.document.uri.fsPath, reviewFile);
  assert.ok(reviewFile.startsWith(process.env.LLM_REVIEW_HOME + path.sep));
  await assert.rejects(fs.stat(path.join(workspace, '.llm-review')), { code: 'ENOENT' });
  for (const line of opening.split('\n')) assert.ok(review.document.getText().includes(line));
  assert.ok(review.document.getText().includes(record.id));
  assert.ok(review.document.getText().includes(record.threadUrl));
  assert.ok(await doc.save());
  await cli('reply', record.id, '--body', 'Which existing mode should I use?');
  await until(() => thread.comments.some(comment => comment.author.name === 'LLM'),
    'CLI reply did not appear in the inline comment thread.');
  await command('post', { thread, text: 'Use the configured mode.' });
  await command('resolve', thread);
  const preview = thread.comments[0].body;
  assert.ok(preview instanceof vscode.MarkdownString);
  assert.equal(preview.supportHtml, true);
  assert.ok(!preview.isTrusted);
  assert.equal(preview.value, resolvedPreview);
  assert.equal(thread.comments[1].body, 'Which existing mode should I use?');
  assert.ok(thread.comments.at(-1).body instanceof vscode.MarkdownString);
  assert.equal(thread.comments.at(-1).body.value, '*Resolved this thread.*');
  const resolvedRecord = JSON.parse(await cli('show', record.id, '--json'));
  assert.equal(resolvedRecord.messages[0].body, opening);
  assert.deepEqual(JSON.parse(await cli('list', '--json')), []);
  // No open reviews means Finish returns before discovering or waking any session.
  await command('finishReview', thread);
  await cli('reopen', record.id);
  await until(() => thread.state === vscode.CommentThreadState.Unresolved, 'CLI reopen did not reach the editor.');
  assert.equal(thread.comments[0].body, opening);
  assert.equal(thread.comments.at(-1).body, 'Reopened this thread.');
  await cli('resolve', record.id);
  await until(() => thread.state === vscode.CommentThreadState.Resolved, 'CLI resolve did not reach the editor.');
  assert.equal(thread.comments[0].body.value, resolvedPreview);
  assert.equal(thread.comments.at(-1).body.value, '*Resolved this thread.*');
  await command('reopen', thread);
  assert.equal(thread.comments[0].body, opening);
  const history = JSON.parse(await cli('show', record.id, '--json'));
  assert.equal(history.status, 'open');
  assert.deepEqual(history.history.map(event => event.type),
    ['created', 'reply', 'reply', 'resolved', 'reopened', 'resolved', 'reopened']);
  const excerpt = await command('original', thread);
  const original = await vscode.workspace.openTextDocument(excerpt.uri);
  assert.equal(original.getText(), 'custom');
  await command('post', { thread: excerpt, text: 'The saved selection still shows the original choice.' });
  assert.equal(thread.comments.at(-1).body, 'The saved selection still shows the original choice.');

  const addThread = async text => {
    const source = await vscode.window.showTextDocument(doc);
    source.selection = new vscode.Selection(0, 6, 0, 10);
    const draft = await command('addComment');
    return command('post', { thread: draft, text });
  };
  const resolvedOpening = 'Verify the variable name.';
  const second = await addThread(resolvedOpening);
  await command('resolve', second);
  const completed = await command('completeReview');
  assert.deepEqual(JSON.parse(await cli('list', '--all', '--json')), []);
  assert.equal(await command('completeReview'), null);
  const [closed] = JSON.parse(await cli('history', '--json'));
  assert.equal(closed.id, completed.id);
  assert.equal(closed.threadIds.length, 2);
  const archived = JSON.parse(await cli('history', closed.id, '--json'));
  assert.deepEqual(archived.threads.map(t => [t.messages[0].body, t.status]).sort(),
    [[opening, 'open'], [resolvedOpening, 'resolved']].sort());
  const transcript = await command('browseCompletedReviews');
  assert.equal(transcript.document.uri.scheme, 'llm-review-history');
  const content = transcript.document.getText();
  for (const part of [closed.id, record.id, opening.split('\n')[0], resolvedOpening, 'Open at completion',
    'Resolved at completion', 'The saved selection still shows the original choice.', 'Which existing mode should I use?']) {
    assert.ok(content.includes(part), 'Missing from completed review: ' + part);
  }
  const nextOpening = 'Review the next change separately.';
  await addThread(nextOpening);
  const current = JSON.parse(await cli('list', '--all', '--json'));
  assert.equal(current.length, 1);
  assert.equal(current[0].messages[0].body, nextOpening);
  assert.ok(!closed.threadIds.includes(current[0].id));
  const currentReview = await fs.readFile(reviewFile, 'utf8');
  assert.ok(currentReview.includes(nextOpening));
  assert.ok(!currentReview.includes(record.id));
  assert.deepEqual(JSON.parse(await cli('history', '--json')), [closed]);
}

async function run() {
  const vscode = require('vscode');
  const root = vscode.workspace.workspaceFolders[0].uri.fsPath;
  const temporary = path.dirname(root);
  const report = path.join(temporary, 'result.json');
  try {
    await exercise(vscode, root, await fs.readFile(path.join(temporary, 'node-path'), 'utf8'));
    await fs.writeFile(report, JSON.stringify({ passed: true }));
  } catch (error) {
    await fs.writeFile(report, JSON.stringify({ passed: false, error: error.stack }));
    throw error;
  }
}

module.exports = { run };

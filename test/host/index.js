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
  const nextThread = await addThread(nextOpening);
  const current = JSON.parse(await cli('list', '--all', '--json'));
  assert.equal(current.length, 1);
  assert.equal(current[0].messages[0].body, nextOpening);
  assert.ok(!closed.threadIds.includes(current[0].id));
  const currentReview = await fs.readFile(reviewFile, 'utf8');
  assert.ok(currentReview.includes(nextOpening));
  assert.ok(!currentReview.includes(record.id));
  assert.deepEqual(JSON.parse(await cli('history', '--json')), [closed]);

  const source = await vscode.window.showTextDocument(doc);
  const rangeOnLine = line => new vscode.Range(line, 6, line, 10);
  assert.ok(await source.edit(edit => edit.insert(new vscode.Position(0, 0), '// first\n// second\n')));
  await until(() => nextThread.range?.isEqual(rangeOnLine(2)), 'Thread did not follow an unsaved insertion.');
  assert.equal(doc.getText(nextThread.range), 'mode');
  const onDisk = JSON.parse(await cli('show', current[0].id, '--json'));
  assert.equal(onDisk.currentLocation.range.start.line, 0);
  assert.ok(await source.edit(edit => edit.delete(new vscode.Range(0, 0, 1, 0))));
  await until(() => nextThread.range?.isEqual(rangeOnLine(1)), 'Thread did not follow an unsaved deletion.');
  assert.ok(await doc.save());

  const saved = doc.getText();
  await vscode.commands.executeCommand('workbench.action.closeActiveEditor');
  await fs.writeFile(doc.uri.fsPath, '// externally inserted\n' + saved);
  await until(() => nextThread.range?.isEqual(rangeOnLine(2)),
    'Closed editor thread did not follow the external file edit in Comments.');
  const moved = JSON.parse(await cli('show', current[0].id, '--json'));
  assert.deepEqual(moved.currentLocation, {
    kind: 'moved', range: { start: { line: 2, character: 6 }, end: { line: 2, character: 10 } },
  });
  assert.deepEqual(moved.anchor, current[0].anchor);
  const reopened = await vscode.workspace.openTextDocument(doc.uri);
  const reopenedEditor = await vscode.window.showTextDocument(reopened);
  assert.equal(reopened.getText(nextThread.range), 'mode');
  const duplicate = reopened.lineAt(2).text;
  assert.ok(await reopenedEditor.edit(edit => {
    edit.insert(new vscode.Position(0, 0), duplicate + '\n');
    edit.insert(new vscode.Position(1, 0), '// another insertion\n');
  }));
  await until(() => nextThread.range?.isEqual(rangeOnLine(4)),
    'The thread followed the new duplicate instead of the original occurrence.');
  assert.ok(await reopenedEditor.edit(edit => edit.replace(new vscode.Range(4, 7, 4, 9), 'utabl')));
  const modified = new vscode.Range(4, 6, 4, 13);
  await until(() => nextThread.range?.isEqual(modified) && nextThread.label === 'LLM Review · selection edited',
    'An edit inside the selection did not update the thread range and label.');
  assert.equal(reopened.getText(modified), 'mutable');
  assert.equal(reopened.getText(rangeOnLine(0)), 'mode');
  const originalView = await command('original', nextThread);
  assert.equal((await vscode.workspace.openTextDocument(originalView.uri)).getText(), 'mode');
  await vscode.window.showTextDocument(reopened);
  await vscode.commands.executeCommand('undo');
  await until(() => nextThread.range?.isEqual(rangeOnLine(4)) && nextThread.label === 'LLM Review · selection moved',
    'Undo did not restore the thread to the reviewed text.');
  assert.equal(reopened.getText(nextThread.range), 'mode');
  assert.ok(await reopened.save());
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

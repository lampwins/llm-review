'use strict';

const path = require('node:path');
const { setTimeout: delay } = require('node:timers/promises');
const vscode = require('vscode');
const store = require('./store');
const { captureAnchor } = require('./anchors');
const { WorkspaceReviews, snapshotScheme } = require('./reviews');
const { historyScheme, registerHistory } = require('./review-history');
const { finishReview, changeDestination, openReviewFile, completeReview, browseCompletedReviews } = require('./review-commands');
const { installSkill } = require('./install-skill');
const { createThreadNavigation, revealThread } = require('./thread-links');
const { createReviewTotals } = require('./review-totals');
const { reviewDirectory } = require('./storage-paths');

function report(error) {
  void vscode.window.showErrorMessage('LLM Review: ' + error.message);
}

async function activate(context) {
  const sessions = new Map();
  const threadLinks = createThreadNavigation({
    sessions, storagePath: context.globalStorageUri.fsPath, remote: vscode.env.remoteName,
    openFolder: root => vscode.commands.executeCommand('vscode.openFolder', vscode.Uri.file(root), { forceNewWindow: true }),
  });
  const bindings = new WeakMap();
  const docTimers = new Map();
  const controller = vscode.comments.createCommentController('llm-review', 'LLM Review');
  const totals = createReviewTotals(vscode, sessions);
  let totalsTimer;
  let docking;
  let totalsDocked = context.globalState.get('fileTotalsDocked', false);
  controller.options = { prompt: 'Reply to this thread', placeHolder: 'Write a review comment…' };
  const finishButton = vscode.window.createStatusBarItem('llmReview.finishReview', vscode.StatusBarAlignment.Right, 50);
  finishButton.name = 'LLM Review';
  context.subscriptions.push(controller, finishButton, totals, registerHistory(sessions));

  function hasSavedThreads() {
    return [...sessions.values()].some(session => session.items.size);
  }

  async function commentsAvailable() {
    // On startup the workbench can register Comments after the extension restores its threads.
    for (const wait of [0, 100, 400, 1500]) {
      if (wait) await delay(wait);
      const commands = await vscode.commands.getCommands(true);
      if (commands.includes('workbench.action.focusCommentsPanel')) return true;
      if (!hasSavedThreads()) break;
    }
    return false;
  }

  function dockFileTotals() {
    docking ??= (async () => {
      if (!await commentsAvailable()) return false;
      await vscode.commands.executeCommand('vscode.moveViews', {
        viewIds: ['llmReview.reviewTotals'], destinationId: 'workbench.panel.comments',
      });
      await vscode.commands.executeCommand('llmReview.reviewTotals.focus', { preserveFocus: true });
      await context.globalState.update('fileTotalsDocked', true);
      totalsDocked = true;
      return true;
    })().finally(() => { docking = undefined; });
    return docking;
  }

  function reviewsChanged() {
    clearTimeout(totalsTimer);
    totalsTimer = setTimeout(() => {
      updateFinishButton();
      totals.update();
      if (!totalsDocked && hasSavedThreads()) {
        dockFileTotals().catch(report);
      }
    }, 50);
  }

  function editorSession() {
    const uri = vscode.window.activeTextEditor?.document.uri;
    if (!uri) return;
    if (uri.scheme === snapshotScheme) return snapshotItem(uri)?.session;
    if (uri.scheme === historyScheme) {
      try { return sessions.get(JSON.parse(uri.query).folder); }
      catch { return; }
    }
    if (uri.scheme === 'git') return source(uri)?.session;
    for (const session of sessions.values()) {
      if (session.reviewFileUri?.toString() === uri.toString()) return session;
    }
    const folder = vscode.workspace.getWorkspaceFolder(uri);
    return folder && sessions.get(folder.uri.toString());
  }

  function updateFinishButton() {
    const active = editorSession();
    const folders = active ? [active] : [...sessions.values()];
    const hasOpenThreads = folders.some(session =>
      [...session.items.values()].some(item => item.data.status === 'open'));
    if (vscode.workspace.isTrusted && hasOpenThreads) {
      finishButton.command = 'llmReview.finishReview';
      finishButton.text = '$(send) Finish Review';
      finishButton.tooltip = 'Send posted review comments to the Codex session for this review';
    } else if (folders.some(session => session.items.size)) {
      finishButton.command = 'llmReview.completeReview';
      finishButton.text = '$(archive) Complete Review';
      finishButton.tooltip = 'Save this review in history and clear its threads from Comments';
    } else {
      finishButton.hide();
      return;
    }
    finishButton.show();
  }

  function source(uri) {
    if (!uri) return;
    let file = uri.fsPath;
    let gitRef;
    let session;
    if (uri.scheme === 'git') {
      // VS Code's Git provider keeps the actual filename in the query for both diff sides.
      try {
        const git = JSON.parse(uri.query);
        if (typeof git.path !== 'string' || !path.isAbsolute(git.path) || typeof git.ref !== 'string') return;
        file = git.path;
        gitRef = git.ref;
      } catch { return; }
      for (const candidate of sessions.values()) {
        const relative = path.relative(candidate.folder.uri.fsPath, file);
        if (!relative || relative === '..' || relative.startsWith('..' + path.sep) || path.isAbsolute(relative)) continue;
        if (!session || session.folder.uri.fsPath.length < candidate.folder.uri.fsPath.length) session = candidate;
      }
    } else if (uri.scheme === 'file' || uri.scheme === 'vscode-remote') {
      const folder = vscode.workspace.getWorkspaceFolder(uri);
      session = folder && sessions.get(folder.uri.toString());
    }
    if (!session) return;
    const relative = path.relative(session.folder.uri.fsPath, file).split(path.sep).join('/');
    if (!relative || ['.git', '.llm-review', '..'].includes(relative.split('/')[0])) return;
    return { session, path: relative, gitRef };
  }

  function addFolder(folder) {
    if (!['file', 'vscode-remote'].includes(folder.uri.scheme)) return;
    const session = new WorkspaceReviews(folder, controller, bindings, source, reviewsChanged);
    sessions.set(folder.uri.toString(), session);
    return session.run(async () => {
      const local = vscode.Uri.file(await reviewDirectory(folder.uri.fsPath));
      if (session.closed) return;
      const base = folder.uri.scheme === 'file' ? local : local.with({ scheme: folder.uri.scheme, authority: folder.uri.authority });
      session.reviewFileUri = vscode.Uri.joinPath(base, 'review.md');
      const changed = () => {
        clearTimeout(session.timer);
        session.timer = setTimeout(() => session.run(() => session.refresh()).catch(report), 75);
      };
      // A new thread and a completed review are published in different directories.
      const watchers = ['events', 'submissions'].map(name => {
        const pattern = new vscode.RelativePattern(vscode.Uri.joinPath(base, name), '**');
        const watcher = vscode.workspace.createFileSystemWatcher(pattern);
        watcher.onDidCreate(changed);
        watcher.onDidChange(changed);
        watcher.onDidDelete(changed);
        return watcher;
      });
      session.watcher = vscode.Disposable.from(...watchers);
      await session.refresh();
    }).then(() => threadLinks.resume(session)).catch(report);
  }

  function snapshotItem(uri) {
    for (const session of sessions.values()) {
      const item = session.items.get(uri.query);
      if (item && session.snapshotUri(item).toString() === uri.toString()) return { session, item };
    }
  }

  context.subscriptions.push(vscode.workspace.registerTextDocumentContentProvider(snapshotScheme, {
    provideTextDocumentContent(uri) { return snapshotItem(uri)?.item.data.anchor.text; },
  }));

  controller.commentingRangeProvider = {
    provideCommentingRanges(doc) {
      if (!source(doc.uri)) return [];
      return [new vscode.Range(new vscode.Position(0, 0), doc.lineAt(doc.lineCount - 1).range.end)];
    },
  };

  function updateDocument(doc) {
    const target = source(doc.uri);
    if (!target) return;
    for (const item of target.session.items.values()) {
      if (item.data.path !== target.path || item.views.has(doc.uri.toString())) continue;
      if (target.gitRef === undefined || target.gitRef === item.data.anchor.gitRef) {
        target.session.attach(item, doc.uri);
      }
    }
    target.session.updateDocument(doc);
  }
  context.subscriptions.push(
    vscode.window.onDidChangeActiveTextEditor(updateFinishButton),
    vscode.workspace.onDidGrantWorkspaceTrust(updateFinishButton),
    vscode.workspace.onDidOpenTextDocument(updateDocument),
    vscode.workspace.onDidChangeTextDocument(({ document, contentChanges }) => {
      if (!contentChanges.length || !source(document.uri)) return;
      clearTimeout(docTimers.get(document));
      docTimers.set(document, setTimeout(() => {
        docTimers.delete(document);
        updateDocument(document);
      }, 150));
    }),
    vscode.workspace.onDidCloseTextDocument(doc => {
      clearTimeout(docTimers.get(doc));
      docTimers.delete(doc);
      if (doc.uri.scheme !== 'git' && doc.uri.scheme !== snapshotScheme) return;
      const session = source(doc.uri)?.session ?? snapshotItem(doc.uri)?.session;
      if (!session) return;
      for (const item of session.items.values()) {
        const key = doc.uri.toString();
        const thread = item.views.get(key);
        if (!thread) continue;
        // Keep a discoverable thread after a transient diff or excerpt editor closes.
        if (item.views.size === 1) {
          if (doc.uri.scheme === snapshotScheme) continue;
          session.attach(item, session.fileUri(item));
        }
        thread.dispose();
        item.views.delete(key);
        reviewsChanged();
      }
    }),
    vscode.workspace.onDidChangeWorkspaceFolders(({ added, removed }) => {
      for (const folder of removed) {
        const key = folder.uri.toString();
        sessions.get(key)?.dispose();
        sessions.delete(key);
      }
      for (const folder of added) addFolder(folder);
      reviewsChanged();
    }),
    vscode.window.onDidChangeWindowState(({ focused }) => {
      if (focused) {
        for (const session of sessions.values()) {
          session.run(() => session.refresh()).then(() => threadLinks.resume(session)).catch(report);
        }
      }
    }),
    { dispose() {
      clearTimeout(totalsTimer);
      for (const timer of docTimers.values()) clearTimeout(timer);
      for (const session of sessions.values()) session.dispose();
    } },
  );

  function command(id, handler) {
    context.subscriptions.push(vscode.commands.registerCommand('llmReview.' + id, handler));
  }

  command('showFileTotals', async () => {
    if (!await dockFileTotals()) {
      void vscode.window.showInformationMessage('Open a reviewed file to show File Totals in Comments.');
    }
  });

  command('installReviewSkill', async () => {
    const client = await vscode.window.showQuickPick([
      { label: 'Codex', target: 'codex', invocation: '$review-followup' },
      { label: 'Claude Code', target: 'claude', invocation: '/review-followup' },
    ], { title: 'Install the personal review-followup skill', placeHolder: 'Choose your terminal agent on this machine' });
    if (!client) return;
    const file = await installSkill(client.target);
    void vscode.window.showInformationMessage('Installed ' + file + '. Invoke ' + client.invocation + ' in your chosen session.');
  });

  function capture(target, doc, range) {
    const anchor = captureAnchor(doc.getText(), range.isEmpty ? doc.lineAt(range.start.line).range : range);
    if (target.gitRef !== undefined) anchor.gitRef = target.gitRef;
    return { ...target, anchor };
  }

  command('addComment', () => {
    const editor = vscode.window.activeTextEditor;
    const target = source(editor?.document.uri);
    if (!target) throw new Error('Open a text file in a workspace folder to start a review.');
    const range = editor.selection.isEmpty ? editor.document.lineAt(editor.selection.active.line).range : editor.selection;
    const draft = controller.createCommentThread(editor.document.uri, range, []);
    bindings.set(draft, capture(target, editor.document, range));
    draft.contextValue = 'draft';
    draft.label = 'New review comment';
    draft.collapsibleState = vscode.CommentThreadCollapsibleState.Expanded;
    return draft;
  });

  command('discard', thread => {
    if (!thread.comments.length) thread.dispose();
  });

  function author(session) {
    return vscode.workspace.getConfiguration('llmReview', session.folder.uri).get('author', 'Reviewer').trim() || 'Reviewer';
  }

  command('post', async ({ thread, text }) => {
    if (!text.trim()) throw new Error('Write a comment before posting.');
    // Native gutter drafts are created by VS Code, so capture their range on first post.
    let binding = bindings.get(thread);
    if (!binding) {
      const target = source(thread.uri);
      if (!target || !thread.range || thread.comments.length) throw new Error('This review thread is unavailable.');
      const doc = await vscode.workspace.openTextDocument(thread.uri);
      binding = capture(target, doc, thread.range);
      bindings.set(thread, binding);
    }
    const { session } = binding;
    return session.run(async () => {
      const current = bindings.get(thread);
      const message = { author: author(session), actor: 'reviewer', body: text };
      const root = session.folder.uri.fsPath;
      let id = current.item?.data.id;
      if (id) await store.reply(root, id, message);
      else id = await store.createThread(root, { path: current.path, anchor: current.anchor, ...message });
      // A write error rejects the native Post action and leaves its draft intact.
      // Once committed, a display failure must not prompt a second submission.
      try {
        await session.applyRecord(await store.readThread(root, id), thread);
      } catch (error) {
        if (!current.item) thread.dispose();
        report(new Error('Comment saved. Could not reload the thread: ' + error.message));
      }
      return thread;
    });
  });

  function persisted(thread) {
    const binding = bindings.get(thread);
    if (!binding?.item) throw new Error('Open a saved review thread first.');
    return binding;
  }

  for (const [action, status] of [['resolve', 'resolved'], ['reopen', 'open']]) {
    command(action, thread => {
      const { session, item } = persisted(thread);
      return session.run(async () => {
        await store.setStatus(session.folder.uri.fsPath, item.data.id, status, { author: author(session), actor: 'reviewer' });
        await session.applyRecord(await store.readThread(session.folder.uri.fsPath, item.data.id));
      });
    });
  }
  command('original', thread => {
    const { session, item } = persisted(thread);
    return revealThread(session, item.data.id, true);
  });

  command('browse', async () => {
    await Promise.all([...sessions.values()].map(s => s.run(() => s.refresh())));
    const choices = [];
    for (const session of sessions.values()) {
      for (const item of session.items.values()) {
        const { path: file, anchor, status, messages, updatedAt } = item.data;
        const location = file + ':' + (anchor.start.line + 1) + ':' + (anchor.start.character + 1);
        choices.push({ label: messages[0].body.replace(/\s+/g, ' ').slice(0, 160),
          description: status + ' · ' + (sessions.size > 1 ? session.folder.name + '/' : '') + location,
          detail: messages.length > 1 ? messages.at(-1).author + ' · ' + messages.at(-1).body.replace(/\s+/g, ' ').slice(0, 160) : undefined,
          session, item, updatedAt, status });
      }
    }
    if (!choices.length) {
      void vscode.window.showInformationMessage('No review threads yet. Select code and choose Add Review Comment.');
      return;
    }
    choices.sort((a, b) => a.status.localeCompare(b.status) || b.updatedAt.localeCompare(a.updatedAt));
    const choice = await vscode.window.showQuickPick(choices, { title: 'Review threads', matchOnDescription: true,
      matchOnDetail: true, placeHolder: 'Search by comment, file, or status' });
    if (choice) return revealThread(choice.session, choice.item.data.id);
  });

  async function chooseWorkspace(thread) {
    const current = bindings.get(thread)?.session ?? editorSession();
    if (current) return current;
    const all = [...sessions.values()];
    if (!all.length) throw new Error('Open a worktree folder to use LLM Review.');
    if (all.length === 1) return all[0];
    const choice = await vscode.window.showQuickPick(all.map(session => ({
      label: session.folder.name, description: session.folder.uri.fsPath, session,
    })), { title: 'Choose the review worktree' });
    return choice?.session;
  }

  for (const [id, action] of [
    ['finishReview', finishReview], ['selectCodexSession', changeDestination], ['openReviewFile', openReviewFile],
    ['completeReview', completeReview], ['browseCompletedReviews', browseCompletedReviews],
  ]) {
    command(id, async thread => {
      const session = await chooseWorkspace(thread);
      if (session) return action(session);
    });
  }
  const ready = Promise.all((vscode.workspace.workspaceFolders ?? []).map(addFolder));
  context.subscriptions.push(vscode.window.registerUriHandler({
    handleUri: uri => ready.then(() => threadLinks.open(uri)).catch(report),
  }));
  await ready;
}

module.exports = { activate };

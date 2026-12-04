'use strict';

const vscode = require('vscode');
const store = require('./store');
const { locateAnchor } = require('./anchors');
const { showHistory } = require('./review-history');

const snapshotScheme = 'llm-review-original';

function toRange({ start, end }) {
  return new vscode.Range(start.line, start.character, end.line, end.character);
}

function sameUri(a, b) {
  return a.toString() === b.toString();
}

function openDocument(uri) {
  return vscode.workspace.textDocuments.find(doc => sameUri(doc.uri, uri));
}

function commentFor(event) {
  return {
    author: { name: event.author },
    body: event.body ?? (event.type === 'resolved'
      ? new vscode.MarkdownString('*Resolved this thread.*')
      : 'Reopened this thread.'),
    timestamp: new Date(event.createdAt),
    mode: vscode.CommentMode.Preview,
  };
}

function resolvedPreview(opening) {
  // Keep the reviewer's text literal inside a single block for the Comments pane.
  const text = opening.replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;')
    .replace(/^[ \t]+|[ \t]{2,}|\t/gm, '<span>$&</span>')
    .replace(/\r\n?|\n/g, '<br>');
  const body = new vscode.MarkdownString(
    '<p><span style="color:var(--vscode-charts-green);">✓ Resolved</span> · ' + text + '</p>');
  body.supportHtml = true;
  return body;
}

class WorkspaceReviews {
  constructor(folder, controller, bindings, source, onChange) {
    this.folder = folder;
    this.controller = controller;
    this.bindings = bindings;
    this.source = source;
    this.onChange = onChange;
    this.items = new Map();
    this.queue = Promise.resolve();
    this.closed = false;
  }

  run(operation) {
    const result = this.queue.then(() => {
      if (this.closed) throw new Error('The review workspace was closed.');
      return operation();
    });
    this.queue = result.catch(() => {});
    return result;
  }

  fileUri(item) {
    return vscode.Uri.joinPath(this.folder.uri, item.data.path);
  }

  snapshotUri(item) {
    return this.fileUri(item).with({ scheme: snapshotScheme, query: item.data.id });
  }

  position(item, thread, doc, text) {
    let kind = 'exact';
    let range = toRange(item.data.anchor);
    if (thread.uri.scheme === snapshotScheme) {
      kind = 'original selection';
      // The snapshot contains only the reviewed excerpt, starting at line zero.
      const end = item.data.anchor.end;
      const start = item.data.anchor.start;
      range = new vscode.Range(0, 0, end.line - start.line,
        end.line === start.line ? end.character - start.character : end.character);
    } else if (doc) {
      const location = locateAnchor(text ?? doc.getText(), item.data.anchor);
      kind = location.kind;
      range = toRange(location.range);
    }
    if (!thread.range?.isEqual(range)) thread.range = range;
    const labels = { exact: 'LLM Review', moved: 'LLM Review · selection moved',
      outdated: 'LLM Review · original selection changed', 'original selection': 'LLM Review · original selection' };
    if (thread.label !== labels[kind]) thread.label = labels[kind];
    return kind;
  }

  attach(item, uri, native) {
    const key = uri.toString();
    let thread = item.views.get(key);
    if (!thread) {
      thread = native ?? this.controller.createCommentThread(uri, toRange(item.data.anchor), []);
      item.views.set(key, thread);
      this.bindings.set(thread, { session: this, item });
      if (!native) thread.collapsibleState = vscode.CommentThreadCollapsibleState.Collapsed;
      this.position(item, thread, openDocument(uri));
      this.render(item, thread);
      this.onChange();
    }
    return thread;
  }

  render(item, thread) {
    const resolved = item.data.status === 'resolved';
    // VS Code uses the opening comment as the preview in the Comments pane.
    const openingBody = item.data.history[0].body;
    item.comments[0].body = resolved ? resolvedPreview(openingBody) : openingBody;
    thread.comments = item.comments;
    thread.contextValue = resolved ? 'resolved' : 'open';
    thread.state = resolved ? vscode.CommentThreadState.Resolved : vscode.CommentThreadState.Unresolved;
    thread.canReply = true;
  }

  async applyRecord(data, draft) {
    if (this.closed) return;
    let item = this.items.get(data.id);
    if (data.completedReview) {
      if (item) this.removeItem(item);
      else draft?.dispose();
      return;
    }
    if (item) {
      if (item.data.history.at(-1).id === data.history.at(-1).id) return;
      item.comments = data.history.map((event, i) =>
        item.data.history[i]?.id === event.id ? item.comments[i] : commentFor(event));
      item.data = data;
      for (const thread of item.views.values()) this.render(item, thread);
      this.onChange();
      return;
    }
    item = { data, comments: data.history.map(commentFor), views: new Map() };
    this.items.set(data.id, item);
    if (draft) this.attach(item, draft.uri, draft);
    for (const doc of vscode.workspace.textDocuments) {
      const target = this.source(doc.uri);
      if (target?.session === this && target.path === data.path &&
          (target.gitRef === undefined || target.gitRef === data.anchor.gitRef)) {
        this.attach(item, doc.uri);
      }
    }
    if (item.views.size) return;
    let uri = this.fileUri(item);
    try {
      await vscode.workspace.fs.stat(uri);
    } catch {
      uri = this.snapshotUri(item);
    }
    if (!this.closed) this.attach(item, uri);
  }

  async refresh() {
    const root = this.folder.uri.fsPath;
    let records;
    try {
      records = await store.ensureReviewFiles(root);
      this.reviewFileError = undefined;
    } catch (error) {
      // Inline comments are still readable when an existing worktree becomes read-only.
      records = await store.readThreads(root);
      if (this.reviewFileError !== error.message) {
        void vscode.window.showErrorMessage('LLM Review could not update the review file: ' + error.message);
        this.reviewFileError = error.message;
      }
    }
    if (this.closed) return;
    const remaining = new Set(this.items.keys());
    for (const data of records) {
      remaining.delete(data.id);
      await this.applyRecord(data);
    }
    for (const id of remaining) this.removeItem(this.items.get(id));
  }

  removeItem(item) {
    for (const thread of item.views.values()) thread.dispose();
    item.views.clear();
    this.items.delete(item.data.id);
    this.onChange();
  }

  showHistory(review, threadId) {
    return showHistory(this, review, threadId);
  }

  updateDocument(doc) {
    let text;
    for (const item of this.items.values()) {
      const view = item.views.get(doc.uri.toString());
      if (view) {
        text ??= doc.getText();
        this.position(item, view, doc, text);
      }
    }
  }

  async reveal(item, original = false) {
    let doc;
    if (!original) {
      try {
        const reviewedDiff = [...item.views.values()].find(thread => thread.uri.scheme === 'git');
        doc = reviewedDiff && openDocument(reviewedDiff.uri);
        doc ??= await vscode.workspace.openTextDocument(this.fileUri(item));
        if (locateAnchor(doc.getText(), item.data.anchor).kind === 'outdated') doc = undefined;
      } catch {
        // The file may have been renamed or removed during the review.
      }
    }
    doc ??= await vscode.workspace.openTextDocument(this.snapshotUri(item));
    const thread = this.attach(item, doc.uri);
    this.position(item, thread, doc);
    const editor = await vscode.window.showTextDocument(doc);
    editor.selection = new vscode.Selection(thread.range.start, thread.range.end);
    editor.revealRange(thread.range, vscode.TextEditorRevealType.InCenterIfOutsideViewport);
    // The user can collapse the widget without updating the extension host's copy.
    // Reassign the state so a second visit to this link also expands the thread.
    if (thread.collapsibleState === vscode.CommentThreadCollapsibleState.Expanded) {
      thread.collapsibleState = vscode.CommentThreadCollapsibleState.Collapsed;
    }
    thread.collapsibleState = vscode.CommentThreadCollapsibleState.Expanded;
    return thread;
  }

  dispose() {
    this.closed = true;
    this.watcher?.dispose();
    clearTimeout(this.timer);
    for (const item of this.items.values()) {
      for (const thread of item.views.values()) thread.dispose();
    }
    this.items.clear();
  }
}

module.exports = { WorkspaceReviews, snapshotScheme };

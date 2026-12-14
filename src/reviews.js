'use strict';

const vscode = require('vscode');
const store = require('./store');
const { locateAnchor } = require('./anchors');
const { showHistory } = require('./review-history');

const snapshotScheme = 'llm-review-original';
const locationLabels = {
  exact: 'LLM Review',
  moved: 'LLM Review · selection moved',
  modified: 'LLM Review · selection edited',
  original: 'LLM Review · original selection',
};

function toRange({ start, end }) {
  return new vscode.Range(start.line, start.character, end.line, end.character);
}

function sameUri(a, b) {
  return a.toString() === b.toString();
}

function openDocument(uri) {
  return vscode.workspace.textDocuments.find(doc => !doc.isClosed && sameUri(doc.uri, uri));
}

// Offsets in one change event all refer to the previous document version.
function trackSelection(previous, changes, doc, anchor) {
  let shift = 0;
  let growth = 0;
  let touched = false;
  for (const { rangeOffset, rangeLength, text } of changes) {
    const end = rangeOffset + rangeLength;
    if (end <= previous.start) shift += text.length - rangeLength;
    else if (rangeOffset < previous.end) {
      // An edit crossing a boundary can move the code elsewhere in the file.
      if (rangeOffset < previous.start || end > previous.end) return;
      touched = true;
      growth += text.length - rangeLength;
    }
  }
  if (touched && previous.end + growth <= previous.start) return;
  const start = doc.positionAt(previous.start + shift);
  const end = doc.positionAt(previous.end + shift + growth);
  const range = new vscode.Range(start, end);
  let edited = previous.location.kind === 'modified';
  if (touched) edited = doc.getText(range).replace(/\r\n?/g, '\n') !== anchor.text.replace(/\r\n?/g, '\n');
  if (edited) return { kind: 'modified', range };
  const same = start.line === anchor.start.line && start.character === anchor.start.character;
  return { kind: same ? 'exact' : 'moved', range };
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

  locationInDocument(item, doc, changes, getText) {
    const previous = item.locations.get(doc);
    if (previous && previous.version === doc.version) return previous.location;
    let location;
    if (changes && previous?.version === doc.version - 1 && previous.start !== undefined) {
      location = trackSelection(previous, changes, doc, item.data.anchor);
    }
    location ??= locateAnchor(getText ? getText() : doc.getText(), item.data.anchor);
    const entry = { version: doc.version, location };
    if (location.kind !== 'outdated') {
      const range = toRange(location.range);
      entry.start = doc.offsetAt(range.start);
      entry.end = doc.offsetAt(range.end);
    }
    item.locations.set(doc, entry);
    return location;
  }

  worktreeLocation(item) {
    const doc = openDocument(this.fileUri(item));
    return doc ? this.locationInDocument(item, doc) : item.data.currentLocation;
  }

  attach(item, uri, range, label, native) {
    const key = uri.toString();
    let thread = item.views.get(key);
    if (!thread) {
      thread = native ?? this.controller.createCommentThread(uri, range, []);
      item.views.set(key, thread);
      this.bindings.set(thread, { session: this, item });
      if (!native) thread.collapsibleState = vscode.CommentThreadCollapsibleState.Collapsed;
      this.render(item, thread);
      this.onChange();
    }
    if (!thread.range?.isEqual(range)) thread.range = range;
    if (thread.label !== label) thread.label = label;
    return thread;
  }

  syncViews(item, draft) {
    const keep = new Set();
    const place = (uri, location) => {
      if (!location?.range || location.kind === 'outdated') return;
      this.attach(item, uri, toRange(location.range), locationLabels[location.kind],
        draft && sameUri(draft.uri, uri) ? draft : undefined);
      keep.add(uri.toString());
    };
    for (const doc of vscode.workspace.textDocuments) {
      if (doc.isClosed || doc.uri.scheme !== 'git') continue;
      const target = this.source(doc.uri);
      if (target?.session === this && target.path === item.data.path && target.gitRef === item.data.anchor.gitRef) {
        place(doc.uri, this.locationInDocument(item, doc));
      }
    }
    const file = this.fileUri(item);
    if (!keep.size || openDocument(file) || item.views.has(file.toString())) {
      place(file, this.worktreeLocation(item));
    }
    const snapshot = this.snapshotUri(item);
    if (!keep.size || openDocument(snapshot)) {
      const { start, end } = item.data.anchor;
      const lastColumn = end.line === start.line ? end.character - start.character : end.character;
      place(snapshot, { kind: 'original', range: new vscode.Range(0, 0, end.line - start.line, lastColumn) });
    }
    for (const [key, thread] of item.views) {
      if (keep.has(key)) continue;
      thread.dispose();
      item.views.delete(key);
      this.onChange();
    }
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

  applyRecord(data, draft) {
    if (this.closed) return;
    let item = this.items.get(data.id);
    if (data.completedReview) {
      if (item) this.removeItem(item);
      else draft?.dispose();
      return;
    }
    if (!item) {
      item = { data, comments: data.history.map(commentFor), views: new Map(), locations: new WeakMap() };
      this.items.set(data.id, item);
    } else if (item.data.history.at(-1).id !== data.history.at(-1).id) {
      item.comments = data.history.map((event, i) =>
        item.data.history[i]?.id === event.id ? item.comments[i] : commentFor(event));
      item.data = data;
      for (const thread of item.views.values()) this.render(item, thread);
      this.onChange();
    }
    item.data = data;
    this.syncViews(item, draft);
    if (draft && !this.bindings.get(draft)?.item) draft.dispose();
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
      this.applyRecord(data);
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

  updateDocument(doc, target, changes) {
    let text;
    const getText = () => text ??= doc.getText();
    for (const item of this.items.values()) {
      if (target.path !== item.data.path || (target.gitRef !== undefined && target.gitRef !== item.data.anchor.gitRef)) continue;
      if (!doc.isClosed) this.locationInDocument(item, doc, changes, getText);
      this.syncViews(item);
    }
  }

  async reveal(item, original = false) {
    let doc;
    if (!original) {
      try {
        const candidate = await vscode.workspace.openTextDocument(this.fileUri(item));
        if (this.locationInDocument(item, candidate).kind !== 'outdated') doc = candidate;
      } catch {
        // The file may have been renamed or removed during the review.
      }
      if (!doc) {
        const diff = [...item.views.values()].find(thread => thread.uri.scheme === 'git');
        if (diff) doc = openDocument(diff.uri);
      }
    }
    doc ??= await vscode.workspace.openTextDocument(this.snapshotUri(item));
    this.syncViews(item);
    const thread = item.views.get(doc.uri.toString());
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

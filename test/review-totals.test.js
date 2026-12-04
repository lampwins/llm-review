'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { createReviewTotals } = require('../src/review-totals');

function uri(path) {
  return { path, authority: '', toString: () => 'file://' + path };
}

function session(root, name, entries) {
  return {
    folder: { name, uri: uri(root) },
    items: new Map(entries.map(([id, path, status]) => [id, { data: { path, status }, views: new Map([['file', {}]]) }])),
  };
}

function mount(sessions, version = '1.147.0') {
  const tree = { dispose() {} };
  let provider;
  const totals = createReviewTotals({
    version,
    EventEmitter: class { fire() {} dispose() {} },
    ThemeIcon: { File: {} },
    Uri: { joinPath: (root, file) => uri(root.path + '/' + file) },
    window: { createTreeView(id, { treeDataProvider }) {
      assert.equal(id, 'llmReview.reviewTotals');
      provider = treeDataProvider;
      return tree;
    } },
  }, sessions);
  return { tree, totals, rows: () => provider.getChildren().map(row => provider.getTreeItem(row)) };
}

test('counts saved threads per file across replies, editor views, reopen and removal', () => {
  const app = session('/work/app', 'app', [
    ['one', 'src/api.js', 'open'], ['two', 'src/api.js', 'resolved'], ['three', 'test/api.js', 'open'],
  ]);
  const { tree, rows, totals } = mount(new Map([['app', app]]));
  const preview = () => rows().map(row => [row.label, row.description]);
  assert.deepEqual(preview(), [['src/api.js', '1 open · 1 resolved'], ['test/api.js', '1 open · 0 resolved']]);
  assert.equal(tree.description, '3 total · 2 open · 1 resolved');
  assert.equal(tree.badge.value, 1);

  const thread = app.items.get('one');
  thread.views = new Map([['file', {}], ['git', {}], ['snapshot', {}]]);
  thread.data.history = [{ type: 'created' }, { type: 'reply' }, { type: 'reply' }, { type: 'resolved' }];
  thread.data.status = 'resolved';
  totals.update();
  assert.deepEqual(preview()[0], ['src/api.js', '0 open · 2 resolved']);
  assert.equal(tree.description, '3 total · 1 open · 2 resolved');
  assert.equal(tree.badge.value, 2);

  thread.data.status = 'open';
  app.items.delete('two');
  app.items.delete('three');
  totals.update();
  assert.deepEqual(preview(), [['src/api.js', '1 open · 0 resolved']]);
  assert.equal(tree.description, '1 total · 1 open · 0 resolved');
  assert.equal(tree.badge, undefined);

  app.items.clear();
  totals.update();
  assert.deepEqual(preview(), []);
  assert.equal(tree.description, '0 total · 0 open · 0 resolved');
  totals.dispose();
});

test('distinguishes identical paths and thread IDs across worktrees, including duplicate folder names', () => {
  const first = session('/work/one', 'app', [['same-id', 'src/main.js', 'resolved']]);
  const second = session('/work/two', 'library', [['same-id', 'src/main.js', 'open']]);
  const sessions = new Map([['two', second], ['one', first]]);
  const { tree, rows, totals } = mount(sessions);
  assert.deepEqual(rows().map(row => row.label), ['app/src/main.js', 'library/src/main.js']);
  assert.equal(tree.description, '2 total · 1 open · 1 resolved');
  const ids = rows().map(row => row.id);
  assert.equal(new Set(ids).size, 2);
  second.folder.name = 'app';
  totals.update();
  assert.deepEqual(rows().map(row => row.label), ['/work/one/src/main.js', '/work/two/src/main.js']);
  assert.deepEqual(rows().map(row => row.id), ids);
  sessions.delete('one');
  totals.update();
  assert.deepEqual(rows().map(row => row.label), ['src/main.js']);
  assert.equal(tree.description, '1 total · 1 open · 0 resolved');
  totals.dispose();
});

test('the tab badge accounts for native open entries on both sides of the VS Code 1.97 change', () => {
  const app = session('/work/app', 'app', [
    ['pending', 'one.js', 'open'], ['fixed', 'two.js', 'resolved'], ['done', 'one.js', 'resolved'],
  ]);
  const sessions = new Map([['app', app]]);
  const views = app.items.get('pending').views;
  views.set('snapshot', {});
  for (const version of ['1.90.0', '1.96.4']) {
    const { tree, totals } = mount(sessions, version);
    assert.equal(tree.badge.value, 3, `VS Code ${version} displays our higher-priority badge`);
    totals.dispose();
  }
  for (const version of ['1.97.0', '1.147.0']) {
    const { tree, totals } = mount(sessions, version);
    assert.equal(tree.badge.value + views.size, 3, `VS Code ${version} adds both numeric badges`);
    assert.equal(tree.description, '3 total · 1 open · 2 resolved');
    totals.dispose();
  }

  app.items.delete('fixed');
  app.items.delete('done');
  const { tree, totals } = mount(sessions);
  // The native badge already counts two open views for this one saved thread.
  assert.equal(tree.badge, undefined);
  assert.equal(tree.description, '1 total · 1 open · 0 resolved');
  totals.dispose();
});

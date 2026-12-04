'use strict';

function describeCounts({ open, resolved }) {
  return `${open} open · ${resolved} resolved`;
}

function createReviewTotals(vscode, sessions) {
  const [major, minor] = vscode.version.split('.').map(Number);
  const addsBadges = major > 1 || (major === 1 && minor >= 97);
  const changes = new vscode.EventEmitter();
  let rows = [];
  const tree = vscode.window.createTreeView('llmReview.reviewTotals', {
    treeDataProvider: {
      onDidChangeTreeData: changes.event,
      getChildren: element => element ? [] : rows,
      getTreeItem: row => row,
    },
  });

  function update() {
    const folderNames = new Set();
    const duplicateNames = new Set();
    for (const { folder } of sessions.values()) {
      if (folderNames.has(folder.name)) duplicateNames.add(folder.name);
      folderNames.add(folder.name);
    }

    rows = [];
    const totals = { open: 0, resolved: 0 };
    let openViews = 0;
    for (const { folder, items } of sessions.values()) {
      const files = new Map();
      for (const { data, views } of items.values()) {
        if (!files.has(data.path)) files.set(data.path, { open: 0, resolved: 0 });
        files.get(data.path)[data.status]++;
        totals[data.status]++;
        if (data.status === 'open') openViews += views.size;
      }
      const root = duplicateNames.has(folder.name) ? folder.uri.authority + folder.uri.path : folder.name;
      for (const [file, counts] of files) {
        rows.push({
          id: JSON.stringify([folder.uri.toString(), file]),
          label: sessions.size > 1 ? root.replace(/\/$/, '') + '/' + file : file,
          description: describeCounts(counts),
          resourceUri: vscode.Uri.joinPath(folder.uri, file),
          iconPath: vscode.ThemeIcon.File,
        });
      }
    }
    rows.sort((a, b) => a.label.localeCompare(b.label));
    const total = totals.open + totals.resolved;
    tree.description = `${total} total · ${describeCounts(totals)}`;
    // Before 1.97 the tree badge takes precedence. Newer versions add the
    // native open-view count, which can exceed the total when a thread has several views.
    const badge = addsBadges ? Math.max(0, total - openViews) : total;
    tree.badge = badge ? { value: badge, tooltip: tree.description } : undefined;
    changes.fire();
  }

  update();
  return { update, dispose() { tree.dispose(); changes.dispose(); } };
}

module.exports = { createReviewTotals };

'use strict';

const vscode = require('vscode');
const { readCompletedReview, readThread } = require('./store');
const { renderCompletedReview } = require('./review-file');

const historyScheme = 'llm-review-history';

function showHistory(session, review, threadId) {
  const title = threadId ? 'Thread ' + threadId.slice(0, 8) :
    'Review ' + review.completedAt.slice(0, 10) + ' ' + review.id.slice(0, 8);
  const uri = vscode.Uri.from({
    scheme: historyScheme,
    path: '/' + title + '.md',
    query: JSON.stringify({ folder: session.folder.uri.toString(), reviewId: review.id, threadId }),
  });
  return vscode.window.showTextDocument(uri);
}

function registerHistory(sessions) {
  return vscode.workspace.registerTextDocumentContentProvider(historyScheme, {
    async provideTextDocumentContent(uri) {
      const { folder, reviewId, threadId } = JSON.parse(uri.query);
      const session = sessions.get(folder);
      if (!session) throw new Error('Open the reviewed worktree to read its history.');
      const root = session.folder.uri.fsPath;
      if (threadId) {
        const thread = await readThread(root, threadId);
        if (thread.completedReview?.id !== reviewId) throw new Error('Thread does not belong to this completed review.');
        return renderCompletedReview(thread.completedReview, [thread]);
      }
      const review = await readCompletedReview(root, reviewId);
      return renderCompletedReview(review, review.threads);
    },
  });
}

module.exports = { historyScheme, registerHistory, showHistory };

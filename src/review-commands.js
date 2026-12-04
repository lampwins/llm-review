'use strict';

const vscode = require('vscode');
const store = require('./store');
const { getBinding, setBinding, confirmReceipt } = require('./submissions');
const { discoverSessions } = require('./codex');
const { submitReview } = require('./finish-review');

const alreadyCompleted = 'This review has already been completed.';

function codexOptions() {
  if (!vscode.workspace.isTrusted) {
    throw new Error('Sending reviews to Codex requires a trusted workspace.');
  }
  const executable = vscode.workspace.getConfiguration('llmReview').get('codexExecutable', 'codex');
  return { executable };
}

function progress(title, task) {
  return vscode.window.withProgress({ location: vscode.ProgressLocation.Notification, title }, task);
}

async function reviewDestination(session, reviewId, forceChoice = false) {
  try {
    const current = await getBinding(session.folder.uri.fsPath, reviewId);
    if (current && !forceChoice) return current;
    return await selectDestination(session, reviewId, current);
  } catch (error) {
    if (error.code !== 'REVIEW_COMPLETED') throw error;
    void vscode.window.showInformationMessage(alreadyCompleted);
  }
}

async function selectDestination(session, reviewId, current) {
  const root = session.folder.uri.fsPath;
  const options = codexOptions();
  const sessions = await progress('Finding Codex sessions for ' + session.folder.name, () => discoverSessions(root, options));
  const choices = sessions.map(({ id, name, preview, updatedAt }) => ({
    label: (name || preview || 'Untitled Codex session').replace(/\s+/g, ' ').slice(0, 100),
    description: id === current ? 'Currently selected' : undefined,
    detail: new Date(updatedAt).toLocaleString() + ' · ' + id,
    id,
  }));
  if (current) choices.push({ label: 'Disconnect this review', id: null });

  if (!choices.length) {
    void vscode.window.showInformationMessage('Open a Codex session in ' + root + ', then choose Finish Review again.');
    return;
  }
  const choice = await vscode.window.showQuickPick(choices, {
    title: 'Codex session for ' + session.folder.name,
    placeHolder: 'Choose the conversation that should receive this review',
    matchOnDetail: true,
  });
  if (!choice) return;
  await setBinding(root, choice.id, reviewId);
  return choice.id;
}

async function finishReview(session) {
  const options = codexOptions();
  const root = session.folder.uri.fsPath;
  const reviewId = await store.activeReviewId(root);
  const records = await session.run(() => store.ensureReviewFiles(root));
  if (!records.some(record => record.status === 'open')) {
    void vscode.window.showInformationMessage('There are no open review threads in ' + session.folder.name + '.');
    return;
  }

  let target = await reviewDestination(session, reviewId);
  if (!target) return;

  const send = retryAttemptId => progress('Sending review to Codex', () =>
    submitReview(root, target, { ...options, retryAttemptId, reviewId }));
  let result;
  try {
    result = await send();
  } catch (error) {
    if (error.code !== 'CODEX_THREAD_UNAVAILABLE') throw error;
    const action = await vscode.window.showWarningMessage(error.message, 'Choose Session');
    if (!action) return;
    target = await reviewDestination(session, reviewId, true);
    if (!target) return;
    result = await send();
  }

  if (result.status === 'uncertain') {
    const choice = await vscode.window.showWarningMessage(
      'Codex may already have received this review. Check the conversation before retrying.',
      { modal: true, detail: result.detail }, 'Mark as Received', 'Retry Submission');
    if (choice === 'Mark as Received') {
      const recorded = await confirmReceipt(root, target, result.attemptId);
      let message = 'Recorded the review as received.';
      if (!recorded) {
        message = await store.activeReviewId(root) === reviewId ? 'The submission changed in another window.' : alreadyCompleted;
      }
      void vscode.window.showInformationMessage(message);
      return;
    }
    if (choice !== 'Retry Submission') return;
    result = await send(result.attemptId);
  }
  if (result.status === 'sent') {
    const noun = result.count === 1 ? 'thread' : 'threads';
    const message = 'Queued ' + result.count + ' review ' + noun + ' in Codex.';
    if (result.warning) void vscode.window.showWarningMessage(message + ' ' + result.warning);
    else void vscode.window.showInformationMessage(message);
  } else if (result.status === 'empty') {
    void vscode.window.showInformationMessage('There are no new review comments to send.');
  } else if (result.status === 'busy') {
    void vscode.window.showInformationMessage('Another submission for this worktree is in progress.');
  } else if (result.status === 'completed') {
    void vscode.window.showInformationMessage(alreadyCompleted);
  } else {
    void vscode.window.showWarningMessage('Delivery is still unconfirmed. Check the selected Codex conversation before retrying.');
  }
  return result;
}

async function openReviewFile(session) {
  const folder = session.folder.uri;
  const records = await session.run(() => store.ensureReviewFiles(folder.fsPath));
  if (!records.length) {
    void vscode.window.showInformationMessage('There are no comments in the active review. Choose Browse Completed Reviews to see earlier reviews.');
    return;
  }
  return vscode.window.showTextDocument(await vscode.workspace.openTextDocument(session.reviewFileUri));
}

async function changeDestination(session) {
  return reviewDestination(session, await store.activeReviewId(session.folder.uri.fsPath), true);
}

function threadCount(review) {
  const count = review.threadIds.length;
  return count + (count === 1 ? ' thread' : ' threads');
}

async function completeReview(session) {
  const root = session.folder.uri.fsPath;
  const reviewId = await store.activeReviewId(root);
  const review = await session.run(async () => {
    const completed = await store.completeReview(root, { expectedReviewId: reviewId });
    await session.refresh();
    return completed;
  });
  if (review) {
    void vscode.window.showInformationMessage('Completed the review and saved ' + threadCount(review) + ' in history.');
  } else if (await store.activeReviewId(root) !== reviewId) {
    void vscode.window.showInformationMessage(alreadyCompleted);
  } else {
    void vscode.window.showInformationMessage('There are no active review threads to complete in ' + session.folder.name + '.');
  }
  return review;
}

async function browseCompletedReviews(session) {
  const reviews = await session.run(() => store.readCompletedReviews(session.folder.uri.fsPath));
  if (!reviews.length) {
    void vscode.window.showInformationMessage('There are no completed reviews in ' + session.folder.name + '.');
    return;
  }
  if (reviews.length === 1) return session.showHistory(reviews[0]);
  const choices = reviews.map(review => ({
    label: new Date(review.completedAt).toLocaleString(),
    description: threadCount(review) + ' · ' + review.id.slice(0, 8),
    review,
  }));
  const selected = await vscode.window.showQuickPick(choices, {
    title: 'Completed reviews for ' + session.folder.name,
    placeHolder: 'Choose a review to open its history',
    matchOnDescription: true,
  });
  if (selected) return session.showHistory(selected.review);
}

module.exports = { finishReview, changeDestination, openReviewFile, completeReview, browseCompletedReviews };

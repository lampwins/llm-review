'use strict';

const { getBinding, beginSubmission, finishSubmission } = require('./submissions');
const { deliverReview } = require('./codex');

async function submitReview(root, threadId, options = {}) {
  let attempt;
  try {
    attempt = await beginSubmission(root, threadId, options);
  } catch (error) {
    if (error.code === 'REVIEW_COMPLETED') return { status: 'completed' };
    throw error;
  }
  if (attempt.status !== 'ready') return attempt;

  const prompt = [
    'I finished a code review in this worktree. Read the submitted comments and original selections in this snapshot.',
    JSON.stringify(attempt.reviewPath),
    'Address the threads in that file. For clarification, post your question as a reply and leave the thread open.',
    'Run the shared review CLI commands printed in the snapshot from this worktree. Before editing or replying, check each thread with show THREAD_ID --json. Skip threads with a completedReview or resolved status.',
    'Post a reply using reply THREAD_ID --stdin and supply your reply on standard input.',
    'When you address a thread, record the change in a reply and use the conditional resolve command printed for that thread in the submitted file. It keeps the thread open if the reviewer added a follow-up.',
    'Later review comments will arrive in a separate submission.',
    'Finish with a bullet summary in this conversation. Give each thread you addressed or left awaiting feedback its own bullet. State the outcome or outstanding question, and include relevant verification.',
    'After editing, run show THREAD_ID --json again. End each thread bullet with its threadUrl and label it with the file and currentLocation.range.start.line plus one. If there is no current range, label it with the file alone. If the URL is unavailable, use the link in the submitted file or include the thread ID.',
  ].join('\n');

  let receipt;
  try {
    receipt = await deliverReview(root, threadId, prompt, {
      ...options,
      beforeQueue: () => getBinding(root, attempt.reviewId),
    });
  } catch (error) {
    await finishSubmission(root, attempt.attemptId, error.deliveryUncertain ? 'uncertain' : 'failed');
    if (error.code === 'REVIEW_COMPLETED') return { status: 'completed' };
    if (error.deliveryUncertain) {
      return { status: 'uncertain', attemptId: attempt.attemptId, detail: error.message };
    }
    throw error;
  }

  try {
    await finishSubmission(root, attempt.attemptId, 'sent');
  } catch (error) {
    throw new Error('Codex queued the review, but the local delivery receipt could not be saved. ' + error.message);
  }
  return { status: 'sent', count: attempt.entries.length, warning: receipt.warning };
}

module.exports = { submitReview };

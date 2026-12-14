#!/usr/bin/env node
'use strict';

const fs = require('node:fs/promises');
const path = require('node:path');
const { parseArgs } = require('node:util');
const store = require('../src/store');
const { location, worktreeLocation, eventVerbs, renderCompletedReview } = require('../src/review-file');
const { reviewDirectory } = require('../src/storage-paths');

const usage = `Usage: llm-review [--workspace <folder>] <command>

  locate [--json]                   Find the worktree root and its Markdown review.
  list [--all] [--json]             List open threads in the current review. --all includes resolved threads.
  history [<review-id>] [--json]    List completed reviews, or read a completed review and its conversations.
  show <id> [--json]                Read a thread from the current review or a completed review.
  reply <id> --body <text>          Add a reply. Use --stdin for a multiline reply.
  resolve <id> [--if-reviewer-event <event-id>]
                                    Resolve a thread, optionally requiring the same reviewer update.
  reopen <id>                       Reopen a resolved thread.

Run from a reviewed workspace or a subdirectory, or select its root with --workspace.
For reply, resolve, or reopen, use --author <name> to override the default author "LLM".
JSON output includes the original anchor and a VS Code threadUrl. Active threads also include currentLocation
from the saved worktree, with a range when the context can be located. Ranges use zero-based lines
and UTF-16 columns with an exclusive end.`;

const flags = {
  workspace: { type: 'string' }, all: { type: 'boolean' }, json: { type: 'boolean' },
  body: { type: 'string' }, stdin: { type: 'boolean' }, author: { type: 'string' },
  'if-reviewer-event': { type: 'string' },
  help: { type: 'boolean', short: 'h' },
};

const commands = {
  locate: ['json'], list: ['all', 'json'], history: ['json'], show: ['json'], reply: ['body', 'stdin', 'author'],
  resolve: ['author', 'if-reviewer-event'], reopen: ['author'],
};

function indent(text) {
  return text.split(/\r?\n/).map(line => '    ' + line).join('\n');
}

function describe(thread) {
  const original = thread.anchor.text === '' ? '    (empty selection)' : indent(thread.anchor.text);
  const source = thread.anchor.gitRef === undefined ? '' : ` [Git: ${thread.anchor.gitRef || 'index'}]`;
  const lines = [`[${thread.status}] ${thread.id}`];
  if (thread.completedReview) lines.push(`Completed review ${thread.completedReview.id} · ${thread.completedReview.completedAt}`);
  lines.push(thread.threadUrl);
  if (thread.currentLocation) lines.push('Location in the saved worktree: ' + worktreeLocation(thread));
  lines.push(`Original selection at ${location(thread)}${source} (1-based, end exclusive)`, original);
  for (const event of thread.history) {
    lines.push('', `${event.createdAt}  ${event.author} ${eventVerbs[event.type]}`);
    if (event.body !== undefined) lines.push(indent(event.body));
  }
  return lines.join('\n');
}

function summary(thread) {
  const body = thread.messages[0].body.replace(/\s+/g, ' ').trim();
  const preview = body.length <= 120 ? body : body.slice(0, 119) + '…';
  const count = thread.messages.length;
  return `[${thread.status}] ${thread.id}  ${worktreeLocation(thread)}  (${count} ${count === 1 ? 'message' : 'messages'})\n    ${preview}`;
}

async function history(root, id, json) {
  if (id !== undefined) {
    const review = await store.readCompletedReview(root, id);
    return json ? JSON.stringify(review, null, 2) : renderCompletedReview(review, review.threads).trimEnd();
  }
  const reviews = await store.readCompletedReviews(root);
  if (json) return JSON.stringify(reviews, null, 2);
  if (!reviews.length) return 'No completed reviews.';
  const lines = reviews.map(review => {
    const count = review.threadIds.length;
    return `${review.completedAt}  ${review.id}  (${count} ${count === 1 ? 'thread' : 'threads'})`;
  });
  return lines.join('\n') + '\n\nUse "history <review-id>" to read a completed review.';
}

async function readStdin() {
  process.stdin.setEncoding('utf8');
  let text = '';
  for await (const chunk of process.stdin) text += chunk;
  return text;
}

async function findWorkspace(start) {
  const initial = await fs.realpath(path.resolve(start));
  let folder = initial;
  for (;;) {
    if (await store.files.eventDirectory(folder, false)) return folder;
    // A nested repository or linked worktree owns its own review.
    try {
      await fs.lstat(path.join(folder, '.git'));
      return folder;
    } catch (error) {
      if (error.code !== 'ENOENT') throw error;
    }
    const parent = path.dirname(folder);
    if (parent === folder) return initial;
    folder = parent;
  }
}

async function main(defaultWorkspace) {
  const { values, positionals } = parseArgs({ options: flags, allowPositionals: true });
  const [command, id] = positionals;
  if (values.help || (command === undefined && !process.argv[2])) {
    console.log(usage);
    return;
  }
  if (!Object.hasOwn(commands, command)) throw new Error(`Expected a review command.\n${usage}`);
  const allowed = ['workspace', ...commands[command]];
  for (const flag of Object.keys(values)) {
    if (!allowed.includes(flag)) throw new Error(`--${flag} cannot be used with ${command}.`);
  }
  if (command === 'history') {
    if (positionals.length > 2) throw new Error('history accepts at most one review ID.');
  } else {
    const needsId = command !== 'list' && command !== 'locate';
    if (positionals.length !== (needsId ? 2 : 1)) {
      throw new Error(needsId ? `${command} requires one thread ID.` : `${command} takes no thread ID.`);
    }
  }
  const root = values.workspace === undefined ? await findWorkspace(defaultWorkspace) : path.resolve(values.workspace);
  const author = values.author ?? 'LLM';
  if (command === 'reply') {
    if ((values.body !== undefined) === Boolean(values.stdin)) {
      throw new Error('Supply either --body <text> or --stdin for the reply.');
    }
    await store.reply(root, id, { author, actor: 'agent', body: values.stdin ? await readStdin() : values.body });
    console.log(`Replied to ${id}.`);
  } else if (command === 'resolve' || command === 'reopen') {
    const status = command === 'resolve' ? 'resolved' : 'open';
    await store.setStatus(root, id, status, { author, actor: 'agent', ifReviewerEvent: values['if-reviewer-event'] });
    console.log(`Thread ${id} is ${status}.`);
  } else if (command === 'locate') {
    if (!await store.files.eventDirectory(root, false)) throw new Error('No saved review found for ' + root);
    await store.ensureReviewFiles(root);
    const reviewFile = path.join(await reviewDirectory(root), 'review.md');
    console.log(values.json ? JSON.stringify({ workspace: root, reviewFile }) : reviewFile);
  } else if (command === 'list') {
    const threads = (await store.readThreads(root)).filter(thread => values.all || thread.status === 'open');
    if (values.json) console.log(JSON.stringify(threads, null, 2));
    else if (!threads.length) console.log(values.all ? 'No threads in the current review. Use "history" to see completed reviews.' : 'No open threads in the current review.');
    else console.log(threads.map(summary).join('\n\n') + '\n\nUse "show <id>" for the selected code and full conversation.');
  } else if (command === 'history') {
    console.log(await history(root, id, values.json));
  } else {
    const thread = await store.readThread(root, id);
    console.log(values.json ? JSON.stringify(thread, null, 2) : describe(thread));
  }
}

function run(defaultWorkspace = '.') {
  return main(defaultWorkspace).catch(err => {
    console.error(`llm-review: ${err.message}`);
    process.exitCode = 1;
  });
}

if (require.main === module) run();
module.exports = run;

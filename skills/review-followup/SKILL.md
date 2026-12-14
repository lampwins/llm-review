---
name: review-followup
description: Address existing inline comments from the LLM Review VS Code extension in the current coding-agent session. Use when asked to pick up a worktree’s review, respond to reviewer feedback, or continue after the reviewer answers.
---

# Review follow-up

Start in the directory the user names, or the current directory when they omit a path. Use the personal review CLI at `~/.llm-review/cli.js` (under `LLM_REVIEW_HOME` when set). In a POSIX shell, locate the review with

```sh
cli="${LLM_REVIEW_HOME:-$HOME/.llm-review}/cli.js"
node "$cli" locate --json
```

Use the returned `workspace` as the working directory for the rest of the pass. Commands below use `$cli` for the same personal CLI path. If the CLI is missing, report its path and the VS Code command **LLM Review: Install Review Follow-Up Skill**. If no review is found, report the directory you checked and ask for the reviewed worktree if needed.

Read the returned `reviewFile` once at the start. It contains the current review’s open threads, original selections, conversations, and a reviewer event ID in each thread’s conditional resolve command. Capture those IDs for this pass. If the user supplied a specific submission file, use its thread list and event IDs instead.

For each thread:

1. Check the current conversation with `node "$cli" show THREAD_ID --json` before editing. Skip resolved threads and any thread with a `completedReview` field, including when following an earlier submission. A completed review is read-only history. If an agent has already asked a question and is still waiting for the reviewer, leave that thread open without repeating the question.
2. Use `currentLocation.range` from `show` to find the reviewed code in the saved worktree. Compare it with the original excerpt in `anchor.text`, especially when the range is marked `modified`. If the current range is missing, use the saved excerpt and surrounding context to identify the code, or ask in the thread. Address the requested change and verify it with relevant checks.
3. Post a concise reply with `node "$cli" reply THREAD_ID --stdin`, supplying the reply on standard input. Include what changed or the answer to the reviewer’s question. For an addressed thread, run `node "$cli" resolve THREAD_ID --if-reviewer-event EVENT_ID` with the ID captured at the start. If the reviewer added feedback in the meantime, leave the newer update open for the next pass.

End the pass with a bullet summary in the invoking conversation. Give each thread you addressed or left awaiting feedback its own bullet. State what changed and whether it was resolved, or spell out the question that still needs an answer. Include relevant verification, using one shared bullet for checks that cover several threads.

After making changes, reread `show THREAD_ID --json`. End each thread bullet with its `threadUrl` and label it with the file and the current line (`currentLocation.range.start.line` plus one). Use the file alone when there is no current range. If an older helper omits the URL, use the thread link in the review file or include the file and thread ID. If there were no open threads, say so in a single bullet.

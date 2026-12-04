'use strict';

const fs = require('node:fs/promises');
const path = require('node:path');
const { createHash, randomUUID } = require('node:crypto');
const { readThread } = require('./store');
const { extensionId } = require('./review-file');

const uuid = '[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}';
const queryPattern = new RegExp('^workspace=([\\s\\S]+)&id=(' + uuid + ')$');
const pendingPattern = new RegExp('^([0-9a-f]{64})\\.(\\d+)\\.(' + uuid + ')\\.(' + uuid + ')$');

function parseThreadUri(uri) {
  // VS Code has decoded uri.query once already. A legal folder name can itself
  // contain an ampersand, plus, percent escape, or even a literal "&id=".
  const match = queryPattern.exec(uri.query);
  if (uri.authority !== extensionId || uri.path !== '/thread' || uri.fragment ||
      !match || !path.isAbsolute(match[1]) || match[1].includes('\0')) {
    throw new Error('Invalid review thread link.');
  }
  return { root: match[1], id: match[2] };
}

function rootKey(root) {
  return createHash('sha256').update(process.platform === 'win32' ? root.toLowerCase() : root).digest('hex');
}

async function revealThread(session, id, original = false) {
  return session.run(async () => {
    const record = await readThread(session.folder.uri.fsPath, id);
    if (record.completedReview) return session.showHistory(record.completedReview, id);
    await session.applyRecord(record);
    return session.reveal(session.items.get(id), original);
  });
}

async function canonicalPath(root) {
  try { return await fs.realpath(root); }
  catch (error) {
    if (error.code === 'ENOENT') return undefined;
    throw error;
  }
}

function createThreadNavigation({ sessions, storagePath, openFolder, remote }) {
  const pendingDir = path.join(storagePath, 'open-thread');

  async function open(uri) {
    const { root, id } = parseThreadUri(uri);
    const folders = [...sessions.values()];
    const exact = folders.find(s => path.relative(s.folder.uri.fsPath, root) === '');
    if (exact) return revealThread(exact, id);
    if (process.platform === 'win32' && /^(?:[\\/]{2}|[\\/][^\\/])/.test(root)) {
      throw new Error('Open the linked worktree in VS Code, then follow its thread link again.');
    }

    const canonical = await canonicalPath(root);
    if (!canonical) throw new Error('The linked worktree is unavailable in this VS Code window: ' + root);
    for (const session of folders) {
      const opened = await canonicalPath(session.folder.uri.fsPath);
      if (opened && path.relative(opened, canonical) === '') return revealThread(session, id);
    }
    if (remote) throw new Error('Open the linked worktree in its VS Code window and follow the thread link again.');

    // The OS delivers extension URIs to the frontmost window. Verify the
    // existing record before asking VS Code to open any other workspace.
    await readThread(canonical, id);
    await fs.mkdir(pendingDir, { recursive: true });
    const name = [rootKey(canonical), Date.now(), id, randomUUID()].join('.');
    const request = path.join(pendingDir, name);
    await fs.writeFile(request, '', { flag: 'wx', mode: 0o600 });
    try {
      await openFolder(canonical);
    } catch (error) {
      await fs.rm(request, { force: true });
      throw error;
    }
  }

  async function resume(session) {
    if (remote) return;
    let requests;
    try { requests = await fs.readdir(pendingDir); }
    catch (error) {
      if (error.code === 'ENOENT') return;
      throw error;
    }
    if (!requests.length) return;
    const root = await canonicalPath(session.folder.uri.fsPath);
    if (!root) return;
    const key = rootKey(root);
    for (const name of requests.sort()) {
      const request = pendingPattern.exec(name);
      if (!request) continue;
      const expired = Date.now() - Number(request[2]) > 5 * 60_000;
      if (!expired && request[1] !== key) continue;
      // Rename atomically claims the source even when two windows resume it
      // simultaneously. A concurrent unlink can succeed twice on macOS.
      const consumed = path.join(pendingDir, 'consumed');
      try { await fs.rename(path.join(pendingDir, name), consumed); }
      catch (error) {
        if (error.code === 'ENOENT') continue; // Another window took this request.
        throw error;
      }
      await fs.rm(consumed, { force: true });
      if (!expired) await revealThread(session, request[3]);
    }
  }

  return { open, resume };
}

module.exports = { createThreadNavigation, parseThreadUri, revealThread };

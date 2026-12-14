'use strict';

const fs = require('node:fs/promises');
const { O_NOFOLLOW, O_NONBLOCK, O_RDONLY } = require('node:fs').constants;
const { createHash } = require('node:crypto');
const os = require('node:os');
const path = require('node:path');

function reviewHome(homeDir = os.homedir()) {
  const override = process.env.LLM_REVIEW_HOME;
  if (override && !path.isAbsolute(override)) throw new Error('LLM_REVIEW_HOME must be an absolute path.');
  return override || path.join(homeDir, '.llm-review');
}

async function directory(dir, create) {
  if (create) {
    try { await fs.mkdir(dir, { mode: 0o700 }); }
    catch (error) { if (error.code !== 'EEXIST') throw error; }
  }
  try {
    if (!(await fs.lstat(dir)).isDirectory()) throw new Error('Expected a review directory at ' + dir + '.');
    return true;
  } catch (error) {
    if (!create && error.code === 'ENOENT') return false;
    throw error;
  }
}

async function ensureReviewHome(home = reviewHome()) {
  if (await directory(home, false)) return;
  await fs.mkdir(path.dirname(home), { recursive: true, mode: 0o700 });
  await directory(home, true);
}

async function readRegular(file, encoding = 'utf8') {
  let handle;
  try {
    if (!(await fs.lstat(file)).isFile()) throw new Error('Expected a regular file at ' + file);
    handle = await fs.open(file, O_RDONLY | (O_NOFOLLOW || 0) | (O_NONBLOCK || 0));
    if (!(await handle.stat()).isFile()) throw new Error('Expected a regular file at ' + file);
    return await handle.readFile(encoding);
  } catch (error) {
    if (error.code !== 'ENOENT') throw error;
  } finally {
    await handle?.close();
  }
}

function hash(value) {
  return createHash('sha256').update(value).digest('hex');
}

async function canonicalPath(root) {
  try { return await fs.realpath(root); }
  catch (error) {
    if (error.code !== 'ENOENT') throw error;
    // Archived reviews can still be opened after the checkout was removed.
    const parent = path.dirname(root);
    if (root === parent) return root;
    return path.join(await canonicalPath(parent), path.basename(root));
  }
}

async function workspaceLocation(workspace) {
  const root = await canonicalPath(path.resolve(workspace));
  let identity;
  let exists = true;
  try {
    const stat = await fs.stat(root, { bigint: true });
    if (!stat.isDirectory()) throw new Error('Expected a workspace folder at ' + root);
    if (stat.ino && stat.birthtimeNs > 0n) identity = [stat.dev, stat.ino, stat.birthtimeNs].join('-');
  } catch (error) {
    if (error.code !== 'ENOENT') throw error;
    exists = false;
  }
  const key = process.platform === 'win32' ? root.toLowerCase() : root;
  const home = reviewHome();
  const trees = path.join(home, 'worktrees');
  const defaultDir = path.join(trees, hash(key));
  const location = { root, identity, exists, dir: defaultDir };
  if (!await directory(home, false) || !await directory(trees, false)) return location;

  async function metadata(dir) {
    const value = await readRegular(path.join(dir, 'workspace.json'));
    if (value === undefined) throw new Error('Missing workspace metadata in ' + dir);
    const stored = JSON.parse(value);
    if (typeof stored.root !== 'string') throw new Error('Invalid workspace metadata in ' + dir);
    return stored;
  }

  function matches(stored) {
    if (identity && stored.identity) return identity === stored.identity;
    return path.relative(root, stored.root) === '';
  }

  const archives = [];
  if (await directory(defaultDir, false)) {
    const stored = await metadata(defaultDir);
    if (matches(stored)) {
      if (exists) return { ...location, stored };
      archives.push({ ...location, stored });
    }
    // A different physical worktree can later occupy the same path.
    if (identity) location.dir = path.join(trees, hash(key + '\0' + identity));
  }
  for (const entry of await fs.readdir(trees, { withFileTypes: true })) {
    if (!entry.isDirectory() || !/^[a-f0-9]{64}$/.test(entry.name)) continue;
    const dir = path.join(trees, entry.name);
    if (dir === defaultDir) continue;
    const stored = await metadata(dir);
    if (matches(stored)) {
      if (exists) return { ...location, dir, stored };
      archives.push({ ...location, dir, stored });
    }
  }
  if (archives.length > 1) {
    throw new Error('Multiple archived worktrees used ' + root + '. Their reviews are in ' +
      archives.map(archive => archive.dir).join(', '));
  }
  return archives[0] || location;
}

async function reviewDirectory(root) {
  return (await workspaceLocation(root)).dir;
}

module.exports = { reviewHome, ensureReviewHome, reviewDirectory, workspaceLocation, canonicalPath, directory, readRegular };

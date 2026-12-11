import fs from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

function asRoots(roots) {
  if (typeof roots === 'string') return [roots];
  if (!Array.isArray(roots)) return [];
  return roots.filter(root => typeof root === 'string' && root.trim().length > 0);
}

function decodeFileUrl(value) {
  if (!/^file:\/\//i.test(value)) return value;
  try {
    return fileURLToPath(value);
  } catch {
    return null;
  }
}

function trimExtendedPrefix(value) {
  return value.replace(/^\\\\\?\\/u, '').replace(/^\/\/\?\//u, '');
}

export function normalizeProjectPath(value) {
  if (typeof value !== 'string' || value.trim().length === 0) return null;
  let candidate = decodeFileUrl(value.trim());
  if (!candidate) return null;
  candidate = trimExtendedPrefix(candidate);
  if (/^[a-zA-Z]:[\\/]/u.test(candidate) || candidate.startsWith('\\')) {
    candidate = path.win32.normalize(candidate);
  } else {
    candidate = path.posix.normalize(candidate);
  }
  if (process.platform === 'win32' && candidate.length === 2 && candidate[1] === ':') {
    candidate += '\\';
  }
  return candidate;
}

function canonicalPath(value) {
  const normalized = normalizeProjectPath(value);
  if (!normalized) return null;
  try {
    return trimExtendedPrefix(fs.realpathSync.native(normalized));
  } catch {
    return normalized;
  }
}

function pathKey(value) {
  const normalized = normalizeProjectPath(value);
  if (!normalized) return null;
  return process.platform === 'win32' ? normalized.toLowerCase() : normalized;
}

function isWithin(parent, child) {
  const parentKey = pathKey(parent);
  const childKey = pathKey(child);
  if (!parentKey || !childKey) return false;
  if (parentKey === childKey) return true;
  const separator = process.platform === 'win32' ? '\\' : '/';
  return childKey.startsWith(parentKey.endsWith(separator) ? parentKey : parentKey + separator);
}

function git(root, args) {
  try {
    return execFileSync('git', ['-C', root, ...args], {
      encoding: 'utf8',
      windowsHide: true,
      timeout: 5000,
      stdio: ['ignore', 'pipe', 'pipe'],
    }).trim();
  } catch {
    return null;
  }
}

function inspectRoot(input, cache) {
  const canonicalRoot = canonicalPath(input);
  if (!canonicalRoot) {
    return { input, path: null, worktreeRoot: null, commonDir: null, branch: null, head: null, isGit: false };
  }
  const cacheKey = pathKey(canonicalRoot);
  if (cache?.has(cacheKey)) return { ...cache.get(cacheKey) };

  let stat;
  try {
    stat = fs.statSync(canonicalRoot);
  } catch {
    const missing = { input, path: canonicalRoot, worktreeRoot: null, commonDir: null, branch: null, head: null, isGit: false, error: 'path-unavailable' };
    cache?.set(cacheKey, missing);
    return { ...missing };
  }
  if (!stat.isDirectory()) {
    const missing = { input, path: canonicalRoot, worktreeRoot: null, commonDir: null, branch: null, head: null, isGit: false, error: 'not-a-directory' };
    cache?.set(cacheKey, missing);
    return { ...missing };
  }

  const inside = git(canonicalRoot, ['rev-parse', '--is-inside-work-tree']);
  if (inside !== 'true') {
    const plain = { input, path: canonicalRoot, worktreeRoot: null, commonDir: null, branch: null, head: null, isGit: false };
    cache?.set(cacheKey, plain);
    return { ...plain };
  }

  const top = git(canonicalRoot, ['rev-parse', '--show-toplevel']);
  const common = git(canonicalRoot, ['rev-parse', '--git-common-dir']);
  const branch = git(canonicalRoot, ['symbolic-ref', '--quiet', '--short', 'HEAD']);
  const head = git(canonicalRoot, ['rev-parse', 'HEAD']);
  const worktreeRoot = top ? canonicalPath(top) : null;
  const commonDir = common
    ? canonicalPath(path.isAbsolute(common) ? common : path.resolve(canonicalRoot, common))
    : null;
  const result = {
    input,
    path: canonicalRoot,
    worktreeRoot,
    commonDir,
    branch: branch || null,
    head: head || null,
    isGit: Boolean(worktreeRoot && commonDir),
  };
  cache?.set(cacheKey, result);
  return { ...result };
}

export function createProjectIdentityCache() {
  return new Map();
}

export function inspectProjectRoots(roots, { cache } = {}) {
  return {
    roots: asRoots(roots).map(root => inspectRoot(root, cache)),
  };
}

export const resolveProjectIdentity = inspectProjectRoots;

export function compareProjectRoots(left, right, { cache } = {}) {
  const leftIdentity = inspectProjectRoots(left, { cache });
  const rightIdentity = inspectProjectRoots(right, { cache });
  const leftRoots = leftIdentity.roots.filter(root => root.path);
  const rightRoots = rightIdentity.roots.filter(root => root.path);
  if (!leftRoots.length || !rightRoots.length) return 'unknown';

  for (const a of leftRoots) {
    for (const b of rightRoots) {
      if (a.worktreeRoot && b.worktreeRoot && pathKey(a.worktreeRoot) === pathKey(b.worktreeRoot)) {
        return 'same-worktree';
      }
    }
  }

  for (const a of leftRoots) {
    for (const b of rightRoots) {
      if (a.isGit && b.isGit && a.commonDir && b.commonDir && pathKey(a.commonDir) === pathKey(b.commonDir)) {
        return 'same-repo';
      }
    }
  }

  for (const a of leftRoots) {
    for (const b of rightRoots) {
      if (isWithin(a.path, b.path) || isWithin(b.path, a.path)) return 'overlap';
    }
  }

  const unavailable = [...leftRoots, ...rightRoots].some(root => root.error === 'path-unavailable' || root.error === 'not-a-directory');
  return unavailable ? 'unknown' : 'cross-project';
}

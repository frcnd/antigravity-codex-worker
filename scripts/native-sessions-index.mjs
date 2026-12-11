import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createRequire } from 'node:module';
import { normalizeProjectPath } from './project-identity.mjs';

const require = createRequire(import.meta.url);

export class NativeSessionError extends Error {
  constructor(code) {
    super(code);
    this.name = 'NativeSessionError';
    this.code = code;
  }
}

export function normalizeNativeTarget(target = {}) {
  const value = typeof target === 'string' ? { kind: target } : (target ?? {});
  const name = String(value.kind ?? value.source ?? value.provider ?? '').toLowerCase();
  if (name === 'codex') return { ...value, kind: 'codex' };
  throw new NativeSessionError('unsupported-native-target');
}

function openDatabase(file) {
  let Database;
  try {
    Database = require('better-sqlite3');
  } catch {
    throw new NativeSessionError('sqlite-runtime-unavailable');
  }
  try {
    return new Database(file, { readonly: true, fileMustExist: true, timeout: 1000 });
  } catch {
    throw new NativeSessionError('native-index-unavailable');
  }
}

function closeDatabase(database) {
  try { database.close(); } catch {}
}

function columns(database, table) {
  return new Set(database.prepare(`PRAGMA table_info(${JSON.stringify(table)})`).all().map(row => row.name));
}

function epochMilliseconds(...values) {
  for (const value of values) {
    if (!Number.isFinite(value) || value <= 0) continue;
    return value >= 100_000_000_000 ? value : value * 1000;
  }
  return null;
}

function isoTime(...values) {
  const milliseconds = epochMilliseconds(...values);
  return milliseconds === null ? null : new Date(milliseconds).toISOString();
}

function displayTitle(value, fallback) {
  if (typeof value !== 'string') return fallback;
  const compact = value.replace(/\s+/gu, ' ').trim();
  if (!compact) return fallback;
  return compact.length <= 240 ? compact : compact.slice(0, 237) + '...';
}

function safePath(value) {
  const normalized = normalizeProjectPath(value);
  return normalized ?? null;
}

function uniqueRoots(values) {
  const seen = new Set();
  const roots = [];
  for (const value of values) {
    const normalized = safePath(value);
    if (!normalized) continue;
    const key = process.platform === 'win32' ? normalized.toLowerCase() : normalized;
    if (seen.has(key)) continue;
    seen.add(key);
    roots.push(normalized);
  }
  return roots;
}

function codexHome(target) {
  return target.home || path.join(os.homedir(), '.codex');
}

function codexDatabase(target) {
  return target.dbPath || target.databasePath || path.join(codexHome(target), 'state_5.sqlite');
}

function codexRoots(database, row) {
  if (!row.project_id) return uniqueRoots([row.cwd]);
  const tables = new Set(database.prepare("SELECT name FROM sqlite_master WHERE type='table'").all().map(item => item.name));
  if (!tables.has('project_roots')) return uniqueRoots([row.cwd]);
  const roots = database.prepare('SELECT path FROM project_roots WHERE project_id=? ORDER BY position').all(row.project_id).map(item => item.path);
  return uniqueRoots([...roots, row.cwd]);
}

function codexRowToSession(database, row) {
  const rolloutPath = safePath(row.rollout_path);
  let rolloutState = 'index-only';
  if (rolloutPath) {
    try {
      if (fs.statSync(rolloutPath).isFile()) rolloutState = 'readable';
      else rolloutState = 'invalid-rollout-path';
    } catch {
      rolloutState = 'rollout-missing';
    }
  }
  return {
    sessionId: row.id,
    title: displayTitle(row.display_title ?? row.name, displayTitle(row.title, row.id)),
    roots: codexRoots(database, row),
    ...(row.project_id ? { projectId: row.project_id } : {}),
    updatedAt: isoTime(row.updated_at_ms, row.recency_at_ms, row.updated_at, row.recency_at, row.created_at_ms, row.created_at),
    source: 'codex',
    ...(row.archived ? { status: 'archived' } : {}),
    connection: {
      state: rolloutState,
      index: 'state_5.sqlite:threads',
      ...(rolloutPath ? { rolloutPath } : {}),
    },
  };
}

function codexSelectSql(database, includeChildren) {
  const threadColumns = columns(database, 'threads');
  if (!threadColumns.has('rollout_path')) {
    throw new NativeSessionError('unsupported-codex-paginated-index');
  }
  const tables = new Set(database.prepare("SELECT name FROM sqlite_master WHERE type='table'").all().map(item => item.name));
  const childFilter = !includeChildren && tables.has('thread_spawn_edges')
    ? ' AND NOT EXISTS (SELECT 1 FROM thread_spawn_edges edge WHERE edge.child_thread_id=t.id)'
    : '';
  const nameExpression = threadColumns.has('name') ? "NULLIF(t.name, '')" : 'NULL';
  return {
    sql: `SELECT t.*, ${nameExpression} AS display_title FROM threads t WHERE COALESCE(t.archived,0)=0${childFilter}`,
    tables,
  };
}

function listCodex(target, { search, limit }) {
  const database = openDatabase(codexDatabase(target));
  try {
    const selected = codexSelectSql(database, false);
    const rows = database.prepare(selected.sql).all();
    const needle = search.trim().toLowerCase();
    const sessions = rows
      .map(row => codexRowToSession(database, row))
      .filter(session => !needle || session.title.toLowerCase().includes(needle) || session.roots.some(root => root.toLowerCase().includes(needle)))
      .sort((a, b) => String(b.updatedAt ?? '').localeCompare(String(a.updatedAt ?? '')))
      .slice(0, limit);
    return { sessions };
  } finally {
    closeDatabase(database);
  }
}

function resolveCodex(target, sessionId) {
  if (typeof sessionId !== 'string' || !sessionId) throw new NativeSessionError('invalid-session-id');
  const database = openDatabase(codexDatabase(target));
  try {
    codexSelectSql(database, true);
    const tables = new Set(database.prepare("SELECT name FROM sqlite_master WHERE type='table'").all().map(item => item.name));
    const nameExpression = columns(database, 'threads').has('name') ? "NULLIF(t.name, '')" : 'NULL';
    const row = database.prepare(`SELECT t.*, ${nameExpression} AS display_title FROM threads t WHERE t.id=?`).get(sessionId);
    if (!row) throw new NativeSessionError('native-session-not-found');
    if (tables.has('thread_spawn_edges') && database.prepare('SELECT 1 FROM thread_spawn_edges WHERE child_thread_id=? LIMIT 1').get(sessionId)) {
      const session = codexRowToSession(database, row);
      session.status = 'child-agent';
      return session;
    }
    return codexRowToSession(database, row);
  } finally {
    closeDatabase(database);
  }
}

function validateOptions(search, limit) {
  if (typeof search !== 'string') throw new NativeSessionError('invalid-search');
  if (!Number.isInteger(limit) || limit < 1 || limit > 100) throw new NativeSessionError('invalid-limit');
}

export async function listNativeSessions(target, { search = '', limit = 30 } = {}) {
  const normalized = normalizeNativeTarget(target);
  validateOptions(search, limit);
  try {
    return listCodex(normalized, { search, limit });
  } catch (error) {
    if (error instanceof NativeSessionError) return { sessions: [], warning: error.code };
    return { sessions: [], warning: 'native-session-index-failed' };
  }
}

export async function resolveNativeSession(target, sessionId) {
  const normalized = normalizeNativeTarget(target);
  if (typeof sessionId !== 'string' || !sessionId) throw new NativeSessionError('invalid-session-id');
  return resolveCodex(normalized, sessionId);
}

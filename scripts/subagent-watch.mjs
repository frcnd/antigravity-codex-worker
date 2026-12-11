import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { setTimeout as delay } from 'node:timers/promises';

export const GLOBAL_SUBAGENT_SIGNALS_ROOT = path.join(os.tmpdir(), 'codex-subagent-signals');
export const HEARTBEAT_FILENAME = '_reconciler-heartbeat.json';
const UUID_JSON_RE = /^[a-f0-9-]{36}\.json$/i;
const ACTIONABLE_STATUSES = new Set([
  'result_available',
  'aborted',
  'failed',
  'needs_reconciliation',
  'submission_unknown',
  'waiting_approval',
  'queued_waiting',
  'cancelled',
]);

function normalizeForCompare(targetPath) {
  const resolved = path.resolve(targetPath);
  const missingSegments = [];
  let cursor = resolved;

  while (!fs.existsSync(cursor)) {
    const parent = path.dirname(cursor);
    if (parent === cursor) break;
    missingSegments.unshift(path.basename(cursor));
    cursor = parent;
  }

  const base = fs.existsSync(cursor) ? fs.realpathSync.native(cursor) : cursor;
  const full = missingSegments.length ? path.join(base, ...missingSegments) : base;
  return process.platform === 'win32' ? full.toLowerCase() : full;
}

function isContainedInRoot(candidatePath, rootResolved) {
  const rootKey = normalizeForCompare(rootResolved);
  const sep = process.platform === 'win32' ? '\\' : '/';
  const rootPrefix = rootKey.endsWith(sep) ? rootKey : rootKey + sep;

  const parentKey = normalizeForCompare(path.dirname(candidatePath));
  if (parentKey !== rootKey && !parentKey.startsWith(rootPrefix)) {
    return false;
  }
  if (fs.existsSync(candidatePath)) {
    const fileKey = normalizeForCompare(candidatePath);
    if (!fileKey.startsWith(rootPrefix)) {
      return false;
    }
  }
  return true;
}

/**
 * Verify that signalPath stays strictly inside an allowed signals directory as a single-level UUID .json file.
 */
export function resolveAllowedSignalPath(signalPath, signalsRoot) {
  if (typeof signalPath !== 'string' || !signalPath.trim()) {
    throw new Error('invalid-signal-path');
  }

  const candidateResolved = path.resolve(signalPath);
  if (!candidateResolved.toLowerCase().endsWith('.json')) {
    throw new Error('signal-path-must-be-json');
  }
  if (fs.existsSync(candidateResolved) && fs.lstatSync(candidateResolved).isSymbolicLink()) {
    throw new Error('signal-path-outside-allowed-dir');
  }

  const rawRoots =
    signalsRoot === undefined
      ? [GLOBAL_SUBAGENT_SIGNALS_ROOT]
      : Array.isArray(signalsRoot)
        ? signalsRoot
        : [signalsRoot];

  for (const rootEntry of rawRoots) {
    if (typeof rootEntry !== 'string' || !rootEntry.trim()) continue;
    const rootResolved = path.resolve(rootEntry);
    if (fs.existsSync(rootResolved) && fs.lstatSync(rootResolved).isSymbolicLink()) {
      continue;
    }
    const rel = path.relative(rootResolved, candidateResolved);
    if (!rel || rel.startsWith('..') || path.isAbsolute(rel)) continue;
    if (rel.includes('\\') || rel.includes('/')) continue;
    if (!UUID_JSON_RE.test(rel)) continue;

    if (isContainedInRoot(candidateResolved, rootResolved)) {
      return candidateResolved;
    }
  }

  throw new Error('signal-path-outside-allowed-dir');
}

function readHeartbeat(signalFile) {
  const hbPath = path.join(path.dirname(signalFile), HEARTBEAT_FILENAME);
  if (!fs.existsSync(hbPath) || fs.lstatSync(hbPath).isSymbolicLink()) {
    return null;
  }
  try {
    return JSON.parse(fs.readFileSync(hbPath, 'utf8'));
  } catch {
    return null;
  }
}

/**
 * Poll a subagent signal JSON file until seq advances beyond afterSeq and status is actionable,
 * or until the reconciler heartbeat goes stale.
 */
export async function watchSubagentSignal({
  signalPath,
  afterSeq = 0,
  timeoutSeconds = 1800,
  pollMs = 500,
  staleSeconds = 45,
  signalsRoot,
  now = () => Date.now(),
} = {}) {
  const safePath = resolveAllowedSignalPath(signalPath, signalsRoot);
  const startedAt = now();
  const deadline = startedAt + Math.max(1, timeoutSeconds) * 1000;
  const interval = Math.max(50, Math.min(10000, pollMs));
  const staleMs = Math.max(5, staleSeconds) * 1000;
  const attemptId = path.basename(safePath, '.json');

  while (now() <= deadline) {
    if (fs.existsSync(safePath)) {
      try {
        const data = JSON.parse(fs.readFileSync(safePath, 'utf8'));
        if (
          data &&
          typeof data.seq === 'number' &&
          data.seq > afterSeq &&
          ACTIONABLE_STATUSES.has(data.status)
        ) {
          return data;
        }
      } catch {
        // Ignore transient parse error during atomic file replacement.
      }
    }

    const hb = readHeartbeat(safePath);
    if (hb?.updatedAt) {
      const hbMs = Date.parse(hb.updatedAt);
      const currentNow = now();
      if (
        Number.isFinite(hbMs) &&
        currentNow - hbMs >= staleMs &&
        currentNow - startedAt >= Math.min(staleMs, 2000)
      ) {
        return {
          status: 'reconciler_stale',
          attemptId,
          afterSeq,
          signalPath: safePath,
          heartbeatUpdatedAt: hb.updatedAt,
          detail: '对账宿主心跳停滞，请立即调用 codex_worker_status 自动恢复，切勿重发任务。',
        };
      }
    }

    if (now() >= deadline) break;
    await delay(interval);
  }

  return {
    status: 'watch_timeout',
    attemptId,
    afterSeq,
    signalPath: safePath,
    detail: '守望达到单次等待上限，请调用 codex_worker_status 检查最新状态，切勿重发。',
  };
}

function parseCliArgs(argv) {
  const opts = { afterSeq: 0, timeoutSeconds: 1800, pollMs: 500, staleSeconds: 45 };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '--signal') opts.signalPath = argv[++i];
    else if (arg === '--after-seq') opts.afterSeq = Number(argv[++i]);
    else if (arg === '--timeout-seconds') opts.timeoutSeconds = Number(argv[++i]);
    else if (arg === '--poll-ms') opts.pollMs = Number(argv[++i]);
    else if (arg === '--stale-seconds') opts.staleSeconds = Number(argv[++i]);
    else throw new Error(`unknown-arg:${arg}`);
  }
  if (!Number.isInteger(opts.afterSeq) || opts.afterSeq < 0) throw new Error('invalid-after-seq');
  if (!Number.isFinite(opts.timeoutSeconds) || opts.timeoutSeconds <= 0) throw new Error('invalid-timeout-seconds');
  if (!Number.isFinite(opts.pollMs) || opts.pollMs < 50) throw new Error('invalid-poll-ms');
  if (!Number.isFinite(opts.staleSeconds) || opts.staleSeconds < 5) throw new Error('invalid-stale-seconds');
  return opts;
}

export function runCli() {
  const opts = parseCliArgs(process.argv.slice(2));
  watchSubagentSignal({ ...opts, signalsRoot: process.env.CODEX_SUBAGENT_SIGNALS_DIR?.trim() || undefined })
    .then((result) => {
      process.stdout.write(`${JSON.stringify(result, null, 2)}\n`);
    })
    .catch((error) => {
      process.stderr.write(`${error?.message ?? 'subagent-watch-failed'}\n`);
      process.exitCode = 1;
    });
}

if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) {
  runCli();
}

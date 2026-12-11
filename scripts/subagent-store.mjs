import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import Database from 'better-sqlite3';
import { atomic } from './atomic-json.mjs';

export const IN_FLIGHT_ATTEMPT_STATES = [
  'submitting',
  'queued',
  'running',
  'candidate_reported',
  'submission_unknown',
];

export const ACCESS_MODES = Object.freeze(['write', 'read_only']);

export const DEFAULT_SUBAGENT_CONFIG = Object.freeze({
  defaultMaxStageRounds: 3,
  defaultMaxTotalRounds: 12,
  maxAllowedRoundsCap: 30,
  defaultHumanPolicy: 'co_drive',
  requireWorkspaceMatch: true,
  blockParallelWriteConflict: false,
  queuedAlertSeconds: 45,
  pollIntervalMs: 3000,
  reconcilerIdleGraceMs: 20000,
  maxReportExcerptChars: 12000,
  handoffThresholdChars: 20000,
});

const HUMAN_POLICIES = new Set(['co_drive', 'pause_on_human']);
const ACCESS_MODE_SET = new Set(ACCESS_MODES);

export function normalizeAccessMode(value, fallback = 'write') {
  if (value === undefined || value === null) return fallback;
  if (typeof value !== 'string' || !ACCESS_MODE_SET.has(value)) {
    throw makeError('invalid-access-mode', { accessMode: value });
  }
  return value;
}

export function normalizeOwnerSession(value) {
  if (value === undefined || value === null || value === '') return null;
  if (typeof value !== 'string') {
    throw makeError('invalid-owner-session');
  }
  if (/[\r\n\0]/.test(value)) {
    throw makeError('invalid-owner-session');
  }
  const trimmed = value.trim();
  if (!trimmed) return null;
  if (trimmed.length > 128) {
    throw makeError('invalid-owner-session');
  }
  return trimmed;
}

function makeError(code, extra = {}) {
  const err = new Error(code);
  err.code = code;
  Object.assign(err, extra);
  return err;
}

function isProcessAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return error?.code === 'EPERM';
  }
}

export function defaultSubagentRoot({ env = process.env, homedir = os.homedir() } = {}) {
  const override = env?.CODEX_SUBAGENT_HOME?.trim();
  return override ? path.resolve(override) : path.join(homedir, '.codex-subagent');
}

export function atomicText(filePath, content) {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  const temp = `${filePath}.${randomUUID()}.tmp`;
  fs.writeFileSync(temp, content, { encoding: 'utf8', flag: 'wx' });
  fs.renameSync(temp, filePath);
}

function parseJson(raw, fallback) {
  if (typeof raw !== 'string' || !raw) return fallback;
  try {
    return JSON.parse(raw);
  } catch {
    return fallback;
  }
}

function normalizeConfig(raw = {}) {
  const merged = { ...DEFAULT_SUBAGENT_CONFIG, ...(raw && typeof raw === 'object' ? raw : {}) };
  if (!Number.isInteger(merged.defaultMaxStageRounds) || merged.defaultMaxStageRounds < 1) {
    throw makeError('invalid-subagent-config', { field: 'defaultMaxStageRounds' });
  }
  if (!Number.isInteger(merged.defaultMaxTotalRounds) || merged.defaultMaxTotalRounds < 1) {
    throw makeError('invalid-subagent-config', { field: 'defaultMaxTotalRounds' });
  }
  if (merged.defaultMaxStageRounds > merged.defaultMaxTotalRounds) {
    throw makeError('default-max-stage-rounds-exceeds-total');
  }
  if (!Number.isInteger(merged.maxAllowedRoundsCap) || merged.maxAllowedRoundsCap < 0) {
    throw makeError('invalid-subagent-config', { field: 'maxAllowedRoundsCap' });
  }
  if (merged.maxAllowedRoundsCap > 0 && merged.defaultMaxTotalRounds > merged.maxAllowedRoundsCap) {
    throw makeError('default-max-total-rounds-exceeds-cap');
  }
  if (!HUMAN_POLICIES.has(merged.defaultHumanPolicy)) {
    throw makeError('invalid-human-policy', { humanPolicy: merged.defaultHumanPolicy });
  }
  if (!Number.isFinite(merged.queuedAlertSeconds) || merged.queuedAlertSeconds < 5) {
    throw makeError('invalid-subagent-config', { field: 'queuedAlertSeconds' });
  }
  if (!Number.isInteger(merged.pollIntervalMs) || merged.pollIntervalMs < 100 || merged.pollIntervalMs > 60000) {
    throw makeError('invalid-subagent-config', { field: 'pollIntervalMs' });
  }
  if (!Number.isInteger(merged.reconcilerIdleGraceMs) || merged.reconcilerIdleGraceMs < 100) {
    throw makeError('invalid-subagent-config', { field: 'reconcilerIdleGraceMs' });
  }
  merged.requireWorkspaceMatch = Boolean(merged.requireWorkspaceMatch);
  merged.blockParallelWriteConflict = Boolean(merged.blockParallelWriteConflict);
  return merged;
}

function mapWorker(row) {
  if (!row) return null;
  return {
    workerId: row.worker_id,
    name: row.name ?? null,
    projectId: row.project_id ?? null,
    roots: parseJson(row.roots_json, []),
    rolloutPath: row.rollout_path ?? null,
    modelId: row.model_id ?? null,
    parentWorkerId: row.parent_worker_id ?? null,
    forkedFromTurnId: row.forked_from_turn_id ?? null,
    ownerSession: row.owner_session ?? null,
    status: row.status,
    humanPolicy: row.human_policy,
    attachedAt: row.attached_at,
    updatedAt: row.updated_at,
  };
}

function mapTask(row) {
  if (!row) return null;
  return {
    taskId: row.task_id,
    workerId: row.worker_id,
    title: row.title ?? null,
    objective: row.objective ?? null,
    acceptanceCriteria: row.acceptance_criteria ?? null,
    workspacePath: row.workspace_path ?? null,
    accessMode: row.access_mode ?? 'write',
    stage: row.stage,
    stageTitle: row.stage_title ?? null,
    stageRound: row.stage_round,
    maxStageRounds: row.max_stage_rounds,
    round: row.round,
    maxTotalRounds: row.max_total_rounds,
    pauseAfterStage: Boolean(row.pause_after_stage),
    stageAdvanceApproved: Boolean(row.stage_advance_approved),
    stages: parseJson(row.stages_json, []),
    humanPolicy: row.human_policy,
    ownerSession: row.owner_session ?? null,
    status: row.status,
    pauseReason: row.pause_reason ?? null,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

function mapAttempt(row) {
  if (!row) return null;
  return {
    attemptId: row.attempt_id,
    taskId: row.task_id,
    workerId: row.worker_id,
    round: row.round,
    stage: row.stage,
    stageRound: row.stage_round,
    roundKind: row.round_kind,
    accessMode: row.access_mode ?? 'write',
    instruction: row.instruction,
    renderedPrompt: row.rendered_prompt,
    handoffPath: row.handoff_path ?? null,
    afterTurnId: row.after_turn_id ?? null,
    queueId: row.queue_id ?? null,
    matchedTurnId: row.matched_turn_id ?? null,
    state: row.state,
    approvalRequestCount: row.approval_request_count,
    humanParticipated: Boolean(row.human_participated),
    humanContextDelta: parseJson(row.human_delta_json, []),
    newerHumanTurns: parseJson(row.newer_human_turns_json, []),
    candidateReply: row.candidate_reply ?? null,
    candidateStopCount: row.candidate_stop_count,
    formalReply: row.formal_reply ?? null,
    reportPath: row.report_path ?? null,
    reportWritten: Boolean(row.report_written),
    signalSeq: row.signal_seq,
    signalSyncedSeq: row.signal_synced_seq,
    warning: row.warning ?? null,
    error: row.error ?? null,
    workspaceConflict: parseJson(row.conflict_json, null),
    ownerSession: row.owner_session ?? null,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

/**
 * Create an authoritative SQLite WAL store for codex-subagent Workers, Tasks, Attempts,
 * consumed Hook events, and fenced On-Demand Reconciler leases.
 */
export function createSubagentStore({
  rootDir = defaultSubagentRoot(),
  now = () => Date.now(),
} = {}) {
  const resolvedRoot = path.resolve(rootDir);
  const dbPath = path.join(resolvedRoot, 'subagent.db');
  const configPath = path.join(resolvedRoot, 'config.json');
  const trackedWorkersPath = path.join(resolvedRoot, 'tracked-workers.json');
  const eventsDir = path.join(resolvedRoot, 'events');
  const reportsDir = path.join(resolvedRoot, 'reports');
  const handoffsDir = path.join(resolvedRoot, 'handoffs');
  const logsDir = path.join(resolvedRoot, 'logs');

  for (const dir of [resolvedRoot, eventsDir, reportsDir, handoffsDir, logsDir]) {
    fs.mkdirSync(dir, { recursive: true });
  }

  const db = new Database(dbPath);
  db.pragma('journal_mode = WAL');
  db.pragma('foreign_keys = ON');
  db.pragma('busy_timeout = 5000');
  db.pragma('synchronous = NORMAL');

  function ensureColumn(table, column, definition) {
    const cols = db.prepare(`PRAGMA table_info(${table})`).all();
    if (!cols.some((c) => c.name === column)) {
      db.exec(`ALTER TABLE ${table} ADD COLUMN ${column} ${definition}`);
    }
  }

  db.transaction(() => {
    db.exec('CREATE TABLE IF NOT EXISTS meta (key TEXT PRIMARY KEY, value TEXT NOT NULL)');
    const version = db.prepare("SELECT value FROM meta WHERE key = 'schema_version'").get()?.value;
    if (version !== undefined && version !== '1' && version !== '2') {
      throw makeError('unsupported-subagent-schema-version', { version });
    }
    if (version === undefined) {
      db.exec(`
        CREATE TABLE workers (
          worker_id TEXT PRIMARY KEY,
          name TEXT,
          project_id TEXT,
          roots_json TEXT NOT NULL DEFAULT '[]',
          rollout_path TEXT,
          model_id TEXT,
          parent_worker_id TEXT,
          forked_from_turn_id TEXT,
          owner_session TEXT,
          status TEXT NOT NULL DEFAULT 'unknown',
          human_policy TEXT NOT NULL DEFAULT 'co_drive',
          attached_at TEXT NOT NULL,
          updated_at TEXT NOT NULL
        );

        CREATE TABLE tasks (
          task_id TEXT PRIMARY KEY,
          worker_id TEXT NOT NULL REFERENCES workers(worker_id),
          title TEXT,
          objective TEXT,
          acceptance_criteria TEXT,
          workspace_path TEXT,
          access_mode TEXT NOT NULL DEFAULT 'write',
          stage INTEGER NOT NULL DEFAULT 1,
          stage_title TEXT,
          stage_round INTEGER NOT NULL DEFAULT 0,
          max_stage_rounds INTEGER NOT NULL DEFAULT 3,
          round INTEGER NOT NULL DEFAULT 0,
          max_total_rounds INTEGER NOT NULL DEFAULT 12,
          pause_after_stage INTEGER NOT NULL DEFAULT 0,
          stage_advance_approved INTEGER NOT NULL DEFAULT 0,
          stages_json TEXT NOT NULL DEFAULT '[]',
          human_policy TEXT NOT NULL DEFAULT 'co_drive',
          owner_session TEXT,
          status TEXT NOT NULL DEFAULT 'active',
          pause_reason TEXT,
          created_at TEXT NOT NULL,
          updated_at TEXT NOT NULL
        );

        CREATE TABLE attempts (
          attempt_id TEXT PRIMARY KEY,
          task_id TEXT NOT NULL REFERENCES tasks(task_id),
          worker_id TEXT NOT NULL REFERENCES workers(worker_id),
          round INTEGER NOT NULL,
          stage INTEGER NOT NULL DEFAULT 1,
          stage_round INTEGER NOT NULL DEFAULT 1,
          round_kind TEXT NOT NULL DEFAULT 'initial',
          access_mode TEXT NOT NULL DEFAULT 'write',
          instruction TEXT NOT NULL,
          rendered_prompt TEXT NOT NULL,
          handoff_path TEXT,
          after_turn_id TEXT,
          queue_id TEXT,
          matched_turn_id TEXT,
          state TEXT NOT NULL,
          approval_request_count INTEGER NOT NULL DEFAULT 0,
          human_participated INTEGER NOT NULL DEFAULT 0,
          human_delta_json TEXT NOT NULL DEFAULT '[]',
          newer_human_turns_json TEXT NOT NULL DEFAULT '[]',
          candidate_reply TEXT,
          candidate_stop_count INTEGER NOT NULL DEFAULT 0,
          formal_reply TEXT,
          report_path TEXT,
          report_written INTEGER NOT NULL DEFAULT 0,
          signal_seq INTEGER NOT NULL DEFAULT 0,
          signal_synced_seq INTEGER NOT NULL DEFAULT 0,
          warning TEXT,
          error TEXT,
          conflict_json TEXT,
          owner_session TEXT,
          created_at TEXT NOT NULL,
          updated_at TEXT NOT NULL
        );

        CREATE UNIQUE INDEX idx_attempts_one_inflight_per_worker
          ON attempts(worker_id)
          WHERE state IN ('submitting', 'queued', 'running', 'candidate_reported', 'submission_unknown');

        CREATE INDEX idx_attempts_task_round ON attempts(task_id, round);
        CREATE INDEX idx_attempts_state ON attempts(state, updated_at);
        CREATE INDEX idx_attempts_worker_turn ON attempts(worker_id, matched_turn_id);
        CREATE INDEX idx_attempts_worker_created ON attempts(worker_id, created_at DESC);
        CREATE INDEX idx_tasks_worker_status ON tasks(worker_id, status, updated_at DESC);
        CREATE INDEX idx_tasks_owner ON tasks(owner_session, updated_at DESC);

        CREATE TABLE consumed_events (
          event_file TEXT PRIMARY KEY,
          worker_id TEXT NOT NULL,
          event_type TEXT NOT NULL,
          turn_id TEXT,
          received_at TEXT NOT NULL,
          consumed_at TEXT NOT NULL
        );

        CREATE TABLE hook_health (
          event_name TEXT PRIMARY KEY,
          last_observed_at TEXT NOT NULL,
          last_worker_id TEXT,
          last_turn_id TEXT
        );

        CREATE TABLE reconciler_lease (
          id INTEGER PRIMARY KEY CHECK (id = 1),
          holder_pid INTEGER,
          holder_id TEXT,
          lease_epoch INTEGER NOT NULL DEFAULT 0,
          acquired_at INTEGER NOT NULL DEFAULT 0,
          expires_at INTEGER NOT NULL DEFAULT 0
        );

        INSERT INTO reconciler_lease (id, holder_pid, holder_id, lease_epoch, acquired_at, expires_at)
          VALUES (1, NULL, NULL, 0, 0, 0);

        INSERT INTO meta (key, value) VALUES ('schema_version', '2');
      `);
    } else if (version === '1') {
      ensureColumn('workers', 'model_id', 'TEXT');
      ensureColumn('workers', 'parent_worker_id', 'TEXT');
      ensureColumn('workers', 'forked_from_turn_id', 'TEXT');
      ensureColumn('workers', 'owner_session', 'TEXT');

      ensureColumn('tasks', 'access_mode', "TEXT NOT NULL DEFAULT 'write'");
      ensureColumn('tasks', 'stage_advance_approved', 'INTEGER NOT NULL DEFAULT 0');
      ensureColumn('tasks', 'owner_session', 'TEXT');

      ensureColumn('attempts', 'access_mode', "TEXT NOT NULL DEFAULT 'write'");
      ensureColumn('attempts', 'conflict_json', 'TEXT');

      db.exec(`
        CREATE INDEX IF NOT EXISTS idx_attempts_worker_turn ON attempts(worker_id, matched_turn_id);
        CREATE INDEX IF NOT EXISTS idx_attempts_worker_created ON attempts(worker_id, created_at DESC);
        CREATE INDEX IF NOT EXISTS idx_tasks_worker_status ON tasks(worker_id, status, updated_at DESC);
        CREATE INDEX IF NOT EXISTS idx_tasks_owner ON tasks(owner_session, updated_at DESC);
      `);
      db.prepare("UPDATE meta SET value = '2' WHERE key = 'schema_version'").run();
    }
  }).immediate();

  const isoNow = () => new Date(now()).toISOString();

  function syncTrackedWorkersFile() {
    const workerIds = db
      .prepare("SELECT worker_id FROM workers WHERE status <> 'detached' ORDER BY worker_id")
      .all()
      .map((r) => r.worker_id);
    atomic(trackedWorkersPath, {
      version: 1,
      updatedAt: isoNow(),
      workerIds,
    });
  }

  if (!fs.existsSync(trackedWorkersPath)) {
    syncTrackedWorkersFile();
  }

  function loadConfig() {
    if (!fs.existsSync(configPath)) {
      return { ...DEFAULT_SUBAGENT_CONFIG };
    }
    const raw = JSON.parse(fs.readFileSync(configPath, 'utf8'));
    return normalizeConfig(raw);
  }

  function saveConfig(patch) {
    const next = normalizeConfig({ ...loadConfig(), ...(patch ?? {}) });
    atomic(configPath, next);
    return next;
  }

  function assertLeaseIfProvided(leaseCtx) {
    if (!leaseCtx) return;
    const ok = db
      .prepare('SELECT 1 FROM reconciler_lease WHERE id = 1 AND holder_id = ? AND lease_epoch = ?')
      .get(leaseCtx.holderId, leaseCtx.leaseEpoch);
    if (!ok) {
      throw makeError('reconciler-lease-lost', {
        holderId: leaseCtx.holderId,
        leaseEpoch: leaseCtx.leaseEpoch,
      });
    }
  }

  function runFenced(leaseCtx, fn) {
    const tx = db.transaction(() => {
      assertLeaseIfProvided(leaseCtx);
      return fn();
    });
    return tx.immediate();
  }

  function acquireLease({ holderId, pid = process.pid, ttlMs = 15000 } = {}) {
    if (typeof holderId !== 'string' || !holderId) throw makeError('invalid-lease-holder');
    const tx = db.transaction(() => {
      const currentNow = now();
      const row = db.prepare('SELECT * FROM reconciler_lease WHERE id = 1').get();
      const expired = !row?.holder_id || (row.expires_at ?? 0) <= currentNow;
      const sameHolder = row?.holder_id === holderId;
      const deadOwner = row?.holder_pid ? !isProcessAlive(row.holder_pid) : true;
      if (!expired && !sameHolder && !deadOwner) {
        return {
          acquired: false,
          holderPid: row.holder_pid,
          holderId: row.holder_id,
          leaseEpoch: row.lease_epoch,
          expiresAt: row.expires_at,
        };
      }
      const nextEpoch = (row?.lease_epoch ?? 0) + 1;
      const expiresAt = currentNow + ttlMs;
      db.prepare(`
        UPDATE reconciler_lease
        SET holder_pid = ?, holder_id = ?, lease_epoch = ?, acquired_at = ?, expires_at = ?
        WHERE id = 1
      `).run(pid, holderId, nextEpoch, currentNow, expiresAt);
      return {
        acquired: true,
        holderPid: pid,
        holderId,
        leaseEpoch: nextEpoch,
        acquiredAt: currentNow,
        expiresAt,
      };
    });
    return tx.immediate();
  }

  function renewLease({ holderId, leaseEpoch, ttlMs = 15000 }) {
    const currentNow = now();
    const res = db
      .prepare(`
        UPDATE reconciler_lease
        SET expires_at = ?
        WHERE id = 1 AND holder_id = ? AND lease_epoch = ?
      `)
      .run(currentNow + ttlMs, holderId, leaseEpoch);
    return res.changes === 1;
  }

  function releaseLease({ holderId, leaseEpoch }) {
    const res = db
      .prepare(`
        UPDATE reconciler_lease
        SET holder_pid = NULL, holder_id = NULL, expires_at = 0
        WHERE id = 1 AND holder_id = ? AND lease_epoch = ?
      `)
      .run(holderId, leaseEpoch);
    return res.changes === 1;
  }

  function getLease() {
    const row = db.prepare('SELECT * FROM reconciler_lease WHERE id = 1').get();
    const currentNow = now();
    const active = Boolean(
      row?.holder_id &&
        (row.expires_at ?? 0) > currentNow &&
        isProcessAlive(row.holder_pid),
    );
    return {
      active,
      holderPid: row?.holder_pid ?? null,
      holderId: row?.holder_id ?? null,
      leaseEpoch: row?.lease_epoch ?? 0,
      acquiredAt: row?.acquired_at ?? 0,
      expiresAt: row?.expires_at ?? 0,
    };
  }

  function upsertWorker({
    workerId,
    name = null,
    projectId = null,
    roots = [],
    rolloutPath = null,
    modelId = null,
    parentWorkerId = null,
    forkedFromTurnId = null,
    ownerSession = undefined,
    clearOwner = false,
    status = 'unknown',
    humanPolicy = 'co_drive',
  }) {
    if (typeof workerId !== 'string' || !/^[a-f0-9-]{36}$/i.test(workerId)) {
      throw makeError('invalid-worker-id', { workerId });
    }
    if (!HUMAN_POLICIES.has(humanPolicy)) {
      throw makeError('invalid-human-policy', { humanPolicy });
    }
    const normalizedOwner =
      clearOwner ? null : ownerSession !== undefined ? normalizeOwnerSession(ownerSession) : undefined;
    const ts = isoNow();
    const tx = db.transaction(() => {
      const existing = db.prepare('SELECT * FROM workers WHERE worker_id = ?').get(workerId);
      if (existing) {
        const nextOwner = clearOwner
          ? null
          : normalizedOwner !== undefined
            ? normalizedOwner
            : existing.owner_session;
        db.prepare(`
          UPDATE workers
          SET name = ?, project_id = ?, roots_json = ?, rollout_path = ?,
              model_id = ?, parent_worker_id = ?, forked_from_turn_id = ?, owner_session = ?,
              status = ?, human_policy = ?, updated_at = ?
          WHERE worker_id = ?
        `).run(
          name ?? existing.name,
          projectId ?? existing.project_id,
          JSON.stringify(Array.isArray(roots) ? roots : parseJson(existing.roots_json, [])),
          rolloutPath ?? existing.rollout_path,
          modelId ?? existing.model_id,
          parentWorkerId ?? existing.parent_worker_id,
          forkedFromTurnId ?? existing.forked_from_turn_id,
          nextOwner ?? null,
          status ?? existing.status,
          humanPolicy ?? existing.human_policy,
          ts,
          workerId,
        );
      } else {
        db.prepare(`
          INSERT INTO workers (
            worker_id, name, project_id, roots_json, rollout_path,
            model_id, parent_worker_id, forked_from_turn_id, owner_session,
            status, human_policy, attached_at, updated_at
          )
          VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        `).run(
          workerId,
          name,
          projectId,
          JSON.stringify(Array.isArray(roots) ? roots : []),
          rolloutPath,
          modelId ?? null,
          parentWorkerId ?? null,
          forkedFromTurnId ?? null,
          normalizedOwner ?? null,
          status,
          humanPolicy,
          ts,
          ts,
        );
      }
      return mapWorker(db.prepare('SELECT * FROM workers WHERE worker_id = ?').get(workerId));
    });
    const worker = tx.immediate();
    syncTrackedWorkersFile();
    return worker;
  }

  function getWorker(workerId) {
    return mapWorker(db.prepare('SELECT * FROM workers WHERE worker_id = ?').get(workerId));
  }

  function listWorkers() {
    return db
      .prepare('SELECT * FROM workers ORDER BY updated_at DESC')
      .all()
      .map(mapWorker);
  }

  function updateWorkerStatus(workerId, status, leaseCtx = null) {
    return runFenced(leaseCtx, () => {
      db.prepare('UPDATE workers SET status = ?, updated_at = ? WHERE worker_id = ?').run(
        status,
        isoNow(),
        workerId,
      );
      return getWorker(workerId);
    });
  }

  function updateWorkerOwner(workerId, ownerSession, leaseCtx = null) {
    const normalized = normalizeOwnerSession(ownerSession);
    return runFenced(leaseCtx, () => {
      db.prepare('UPDATE workers SET owner_session = ?, updated_at = ? WHERE worker_id = ?').run(
        normalized,
        isoNow(),
        workerId,
      );
      return getWorker(workerId);
    });
  }

  function detachWorker(workerId) {
    const active = getActiveAttemptForWorker(workerId);
    if (active) {
      throw makeError('worker-has-inflight-attempt', {
        workerId,
        attemptId: active.attemptId,
        state: active.state,
      });
    }
    const tx = db.transaction(() => {
      const hasTasks = db.prepare('SELECT 1 FROM tasks WHERE worker_id = ? LIMIT 1').get(workerId);
      if (hasTasks) {
        // Keep historical task/attempt foreign keys intact; mark worker detached and clear owner.
        db.prepare('UPDATE workers SET status = ?, owner_session = NULL, updated_at = ? WHERE worker_id = ?').run(
          'detached',
          isoNow(),
          workerId,
        );
      } else {
        db.prepare('DELETE FROM workers WHERE worker_id = ?').run(workerId);
      }
    });
    tx.immediate();
    syncTrackedWorkersFile();
    return { detached: true, workerId };
  }

  function getTask(taskId) {
    return mapTask(db.prepare('SELECT * FROM tasks WHERE task_id = ?').get(taskId));
  }

  function listTasks(limit = 50) {
    const rows =
      limit > 0
        ? db.prepare('SELECT * FROM tasks ORDER BY updated_at DESC LIMIT ?').all(limit)
        : db.prepare('SELECT * FROM tasks ORDER BY updated_at DESC').all();
    return rows.map(mapTask);
  }

  function listActiveTasksForWorker(workerId) {
    return db
      .prepare(`
        SELECT * FROM tasks
        WHERE worker_id = ? AND status NOT IN ('completed', 'cancelled')
        ORDER BY updated_at DESC
      `)
      .all(workerId)
      .map(mapTask);
  }

  function getAttempt(attemptId) {
    return mapAttempt(db.prepare('SELECT * FROM attempts WHERE attempt_id = ?').get(attemptId));
  }

  function getActiveAttemptForWorker(workerId) {
    const row = db
      .prepare(`
        SELECT * FROM attempts
        WHERE worker_id = ?
          AND state IN ('submitting', 'queued', 'running', 'candidate_reported', 'submission_unknown')
        LIMIT 1
      `)
      .get(workerId);
    return mapAttempt(row);
  }

  function getLatestAttemptForTask(taskId) {
    return mapAttempt(
      db
        .prepare(`
          SELECT * FROM attempts
          WHERE task_id = ?
          ORDER BY
            CASE WHEN state = 'failed' AND queue_id IS NULL AND matched_turn_id IS NULL THEN 0 ELSE 1 END DESC,
            round DESC,
            rowid DESC
          LIMIT 1
        `)
        .get(taskId),
    );
  }

  function listAttemptsForTask(taskId) {
    return db
      .prepare('SELECT * FROM attempts WHERE task_id = ? ORDER BY round ASC')
      .all(taskId)
      .map(mapAttempt);
  }

  function listAttemptsForWorker(workerId, { limit = 10, offset = 0 } = {}) {
    const safeLimit = Math.max(1, Math.min(100, Number(limit) || 10));
    const safeOffset = Math.max(0, Number(offset) || 0);
    const rows = db
      .prepare(`
        SELECT * FROM attempts
        WHERE worker_id = ?
        ORDER BY created_at DESC, rowid DESC
        LIMIT ? OFFSET ?
      `)
      .all(workerId, safeLimit + 1, safeOffset);
    const hasMore = rows.length > safeLimit;
    const attempts = rows.slice(0, safeLimit).map(mapAttempt);
    const totalCount =
      db.prepare('SELECT COUNT(*) AS cnt FROM attempts WHERE worker_id = ?').get(workerId)?.cnt ?? 0;
    return { attempts, hasMore, totalCount };
  }

  function getAttemptsByMatchedTurnIds(workerId, turnIds) {
    const map = new Map();
    const clean = Array.isArray(turnIds)
      ? [...new Set(turnIds.filter((id) => typeof id === 'string' && id.length > 0))]
      : [];
    if (clean.length === 0) return map;
    const placeholders = clean.map(() => '?').join(', ');
    const rows = db
      .prepare(`
        SELECT * FROM attempts
        WHERE worker_id = ? AND matched_turn_id IN (${placeholders})
        ORDER BY report_written DESC, created_at DESC, rowid DESC
      `)
      .all(workerId, ...clean);
    for (const row of rows) {
      const mapped = mapAttempt(row);
      if (mapped.matchedTurnId && !map.has(mapped.matchedTurnId)) {
        map.set(mapped.matchedTurnId, mapped);
      }
    }
    return map;
  }

  function listInFlightAttempts() {
    return db
      .prepare(`
        SELECT * FROM attempts
        WHERE state IN ('submitting', 'queued', 'running', 'candidate_reported', 'submission_unknown')
        ORDER BY created_at ASC
      `)
      .all()
      .map(mapAttempt);
  }

  function createTaskAndSubmittingAttempt({ task, attempt, isNewTask, prevAttemptTransition = null }) {
    const tx = db.transaction(() => {
      const ts = isoNow();
      const taskAccessMode = normalizeAccessMode(task.accessMode, 'write');
      const taskOwner = normalizeOwnerSession(task.ownerSession);
      const attemptAccessMode = normalizeAccessMode(attempt.accessMode, taskAccessMode);
      const attemptOwner = normalizeOwnerSession(attempt.ownerSession);

      if (isNewTask) {
        db.prepare(`
          INSERT INTO tasks (
            task_id, worker_id, title, objective, acceptance_criteria, workspace_path,
            access_mode, stage, stage_title, stage_round, max_stage_rounds, round, max_total_rounds,
            pause_after_stage, stage_advance_approved, stages_json, human_policy, owner_session,
            status, pause_reason, created_at, updated_at
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        `).run(
          task.taskId,
          task.workerId,
          task.title ?? null,
          task.objective ?? null,
          task.acceptanceCriteria ?? null,
          task.workspacePath ?? null,
          taskAccessMode,
          task.stage,
          task.stageTitle ?? null,
          task.stageRound,
          task.maxStageRounds,
          task.round,
          task.maxTotalRounds,
          task.pauseAfterStage ? 1 : 0,
          task.stageAdvanceApproved ? 1 : 0,
          JSON.stringify(task.stages ?? []),
          task.humanPolicy,
          taskOwner,
          task.status,
          task.pauseReason ?? null,
          ts,
          ts,
        );
      } else {
        db.prepare(`
          UPDATE tasks
          SET title = ?, objective = ?, acceptance_criteria = ?, workspace_path = ?,
              access_mode = ?, stage = ?, stage_title = ?, stage_round = ?, max_stage_rounds = ?,
              round = ?, max_total_rounds = ?, pause_after_stage = ?, stage_advance_approved = ?,
              stages_json = ?, human_policy = ?, owner_session = ?, status = ?, pause_reason = ?,
              updated_at = ?
          WHERE task_id = ?
        `).run(
          task.title ?? null,
          task.objective ?? null,
          task.acceptanceCriteria ?? null,
          task.workspacePath ?? null,
          taskAccessMode,
          task.stage,
          task.stageTitle ?? null,
          task.stageRound,
          task.maxStageRounds,
          task.round,
          task.maxTotalRounds,
          task.pauseAfterStage ? 1 : 0,
          task.stageAdvanceApproved ? 1 : 0,
          JSON.stringify(task.stages ?? []),
          task.humanPolicy,
          taskOwner,
          task.status,
          task.pauseReason ?? null,
          ts,
          task.taskId,
        );
      }

      if (prevAttemptTransition?.attemptId && prevAttemptTransition?.nextState) {
        const res = db
          .prepare(`
            UPDATE attempts
            SET state = ?, updated_at = ?
            WHERE attempt_id = ? AND state = ?
          `)
          .run(
            prevAttemptTransition.nextState,
            ts,
            prevAttemptTransition.attemptId,
            prevAttemptTransition.expectedState ?? 'result_available',
          );
        if (res.changes !== 1) {
          throw makeError('attempt-state-conflict', {
            attemptId: prevAttemptTransition.attemptId,
            expectedStates: [prevAttemptTransition.expectedState ?? 'result_available'],
          });
        }
      }

      try {
        db.prepare(`
          INSERT INTO attempts (
            attempt_id, task_id, worker_id, round, stage, stage_round, round_kind,
            access_mode, instruction, rendered_prompt, handoff_path, after_turn_id, queue_id,
            matched_turn_id, state, approval_request_count, human_participated,
            human_delta_json, newer_human_turns_json, candidate_reply, candidate_stop_count,
            formal_reply, report_path, report_written, signal_seq, signal_synced_seq,
            warning, error, conflict_json, owner_session, created_at, updated_at
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        `).run(
          attempt.attemptId,
          attempt.taskId,
          attempt.workerId,
          attempt.round,
          attempt.stage,
          attempt.stageRound,
          attempt.roundKind,
          attemptAccessMode,
          attempt.instruction,
          attempt.renderedPrompt,
          attempt.handoffPath ?? null,
          attempt.afterTurnId ?? null,
          attempt.queueId ?? null,
          attempt.matchedTurnId ?? null,
          attempt.state,
          attempt.approvalRequestCount ?? 0,
          attempt.humanParticipated ? 1 : 0,
          JSON.stringify(attempt.humanContextDelta ?? []),
          JSON.stringify(attempt.newerHumanTurns ?? []),
          attempt.candidateReply ?? null,
          attempt.candidateStopCount ?? 0,
          attempt.formalReply ?? null,
          attempt.reportPath ?? null,
          attempt.reportWritten ? 1 : 0,
          attempt.signalSeq ?? 0,
          attempt.signalSyncedSeq ?? 0,
          attempt.warning ?? null,
          attempt.error ?? null,
          attempt.workspaceConflict ? JSON.stringify(attempt.workspaceConflict) : null,
          attemptOwner,
          ts,
          ts,
        );
      } catch (err) {
        if (err?.code === 'SQLITE_CONSTRAINT_UNIQUE' || String(err?.message).includes('UNIQUE')) {
          throw makeError('worker-already-has-inflight-attempt', { workerId: attempt.workerId });
        }
        throw err;
      }

      return {
        task: getTask(task.taskId),
        attempt: getAttempt(attempt.attemptId),
      };
    });
    return tx.immediate();
  }

  function updateTask(taskId, patch, leaseCtx = null) {
    return runFenced(leaseCtx, () => {
      const current = getTask(taskId);
      if (!current) throw makeError('task-not-found', { taskId });
      const next = { ...current, ...patch };
      const nextAccessMode = normalizeAccessMode(next.accessMode, current.accessMode ?? 'write');
      const nextOwner =
        patch.ownerSession !== undefined ? normalizeOwnerSession(patch.ownerSession) : current.ownerSession;
      db.prepare(`
        UPDATE tasks
        SET title = ?, objective = ?, acceptance_criteria = ?, workspace_path = ?,
            access_mode = ?, stage = ?, stage_title = ?, stage_round = ?, max_stage_rounds = ?,
            round = ?, max_total_rounds = ?, pause_after_stage = ?, stage_advance_approved = ?,
            stages_json = ?, human_policy = ?, owner_session = ?, status = ?, pause_reason = ?,
            updated_at = ?
        WHERE task_id = ?
      `).run(
        next.title ?? null,
        next.objective ?? null,
        next.acceptanceCriteria ?? null,
        next.workspacePath ?? null,
        nextAccessMode,
        next.stage,
        next.stageTitle ?? null,
        next.stageRound,
        next.maxStageRounds,
        next.round,
        next.maxTotalRounds,
        next.pauseAfterStage ? 1 : 0,
        next.stageAdvanceApproved ? 1 : 0,
        JSON.stringify(next.stages ?? []),
        next.humanPolicy,
        nextOwner ?? null,
        next.status,
        next.pauseReason ?? null,
        isoNow(),
        taskId,
      );
      return getTask(taskId);
    });
  }

  function updateAttempt(attemptId, patch, { expectedStates = null, leaseCtx = null, bumpSignal = false } = {}) {
    return runFenced(leaseCtx, () => {
      const current = getAttempt(attemptId);
      if (!current) throw makeError('attempt-not-found', { attemptId });
      if (Array.isArray(expectedStates) && !expectedStates.includes(current.state)) {
        throw makeError('attempt-state-conflict', {
          attemptId,
          expectedStates,
          actualState: current.state,
        });
      }
      const next = { ...current, ...patch };
      const signalSeq = bumpSignal ? current.signalSeq + 1 : (patch.signalSeq ?? current.signalSeq);
      db.prepare(`
        UPDATE attempts
        SET queue_id = ?, matched_turn_id = ?, state = ?, approval_request_count = ?,
            human_participated = ?, human_delta_json = ?, newer_human_turns_json = ?,
            candidate_reply = ?, candidate_stop_count = ?, formal_reply = ?,
            report_path = ?, report_written = ?, signal_seq = ?, signal_synced_seq = ?,
            warning = ?, error = ?, conflict_json = ?, updated_at = ?
        WHERE attempt_id = ?
      `).run(
        next.queueId ?? null,
        next.matchedTurnId ?? null,
        next.state,
        next.approvalRequestCount ?? 0,
        next.humanParticipated ? 1 : 0,
        JSON.stringify(next.humanContextDelta ?? []),
        JSON.stringify(next.newerHumanTurns ?? []),
        next.candidateReply ?? null,
        next.candidateStopCount ?? 0,
        next.formalReply ?? null,
        next.reportPath ?? null,
        next.reportWritten ? 1 : 0,
        signalSeq,
        next.signalSyncedSeq ?? current.signalSyncedSeq,
        next.warning ?? null,
        next.error ?? null,
        next.workspaceConflict ? JSON.stringify(next.workspaceConflict) : null,
        isoNow(),
        attemptId,
      );
      return getAttempt(attemptId);
    });
  }

  function markArtifactsSynced(attemptId, { reportWritten, reportPath, signalSyncedSeq } = {}) {
    const tx = db.transaction(() => {
      const current = getAttempt(attemptId);
      if (!current) return null;
      const nextReportWritten = reportWritten !== undefined ? (reportWritten ? 1 : 0) : (current.reportWritten ? 1 : 0);
      const nextReportPath = reportPath !== undefined ? reportPath : current.reportPath;
      const nextSynced =
        signalSyncedSeq !== undefined
          ? Math.max(current.signalSyncedSeq, signalSyncedSeq)
          : current.signalSyncedSeq;
      db.prepare(`
        UPDATE attempts
        SET report_written = ?, report_path = ?, signal_synced_seq = ?, updated_at = ?
        WHERE attempt_id = ?
      `).run(nextReportWritten, nextReportPath, nextSynced, isoNow(), attemptId);
      return getAttempt(attemptId);
    });
    return tx.immediate();
  }

  function isEventConsumed(eventFile) {
    return Boolean(
      db.prepare('SELECT 1 FROM consumed_events WHERE event_file = ?').get(eventFile),
    );
  }

  function markEventConsumed({ eventFile, workerId, eventType, turnId = null, receivedAt }, leaseCtx = null) {
    return runFenced(leaseCtx, () => {
      const ts = isoNow();
      db.prepare(`
        INSERT OR IGNORE INTO consumed_events (event_file, worker_id, event_type, turn_id, received_at, consumed_at)
        VALUES (?, ?, ?, ?, ?, ?)
      `).run(eventFile, workerId, eventType, turnId, receivedAt, ts);
      db.prepare(`
        INSERT INTO hook_health (event_name, last_observed_at, last_worker_id, last_turn_id)
        VALUES (?, ?, ?, ?)
        ON CONFLICT(event_name) DO UPDATE SET
          last_observed_at = excluded.last_observed_at,
          last_worker_id = excluded.last_worker_id,
          last_turn_id = excluded.last_turn_id
      `).run(eventType, receivedAt ?? ts, workerId, turnId);
    });
  }

  function getHookHealth() {
    const rows = db.prepare('SELECT * FROM hook_health').all();
    const map = {};
    for (const r of rows) {
      map[r.event_name] = {
        lastObservedAt: r.last_observed_at,
        lastWorkerId: r.last_worker_id ?? null,
        lastTurnId: r.last_turn_id ?? null,
      };
    }
    return map;
  }

  function close() {
    try {
      db.close();
    } catch {}
  }

  return {
    rootDir: resolvedRoot,
    dbPath,
    configPath,
    trackedWorkersPath,
    eventsDir,
    reportsDir,
    handoffsDir,
    logsDir,
    db,
    loadConfig,
    saveConfig,
    runFenced,
    acquireLease,
    renewLease,
    releaseLease,
    getLease,
    upsertWorker,
    getWorker,
    listWorkers,
    updateWorkerStatus,
    updateWorkerOwner,
    detachWorker,
    getTask,
    listTasks,
    listActiveTasksForWorker,
    getAttempt,
    getActiveAttemptForWorker,
    getLatestAttemptForTask,
    listAttemptsForTask,
    listAttemptsForWorker,
    getAttemptsByMatchedTurnIds,
    listInFlightAttempts,
    createTaskAndSubmittingAttempt,
    updateTask,
    updateAttempt,
    markArtifactsSynced,
    isEventConsumed,
    markEventConsumed,
    getHookHealth,
    close,
  };
}

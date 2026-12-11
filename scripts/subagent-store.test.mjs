import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import {
  createSubagentStore,
  normalizeAccessMode,
  normalizeOwnerSession,
} from './subagent-store.mjs';
import Database from 'better-sqlite3';
import {
  installCodexHooks,
  uninstallCodexHooks,
  inspectCodexHooks,
} from './install-codex-hooks.mjs';

function makeTempDir(t, prefix, onCleanup = null) {
  const dir = path.join(os.tmpdir(), `${prefix}-${randomUUID()}`);
  fs.mkdirSync(dir, { recursive: true });
  t.after(() => {
    try { onCleanup?.(); } catch {}
    fs.rmSync(dir, { recursive: true, force: true });
  });
  return dir;
}

test('subagent store enforces one in-flight attempt per worker and fenced reconciler leases', (t) => {
  let store = null;
  const root = makeTempDir(t, 'chc-sub-store', () => store?.close());
  let clock = 100000;
  store = createSubagentStore({ rootDir: root, now: () => clock });

  const w1 = randomUUID();
  const w2 = randomUUID();
  store.upsertWorker({ workerId: w1, name: 'Worker 1', roots: ['D:\\proj1'] });
  store.upsertWorker({ workerId: w2, name: 'Worker 2', roots: ['D:\\proj2'] });

  const tracked = JSON.parse(fs.readFileSync(store.trackedWorkersPath, 'utf8'));
  assert.deepEqual(tracked.workerIds.sort(), [w1, w2].sort());

  // A7 DB-level constraint: only one in-flight attempt per worker
  const t1 = randomUUID();
  const a1 = randomUUID();
  store.createTaskAndSubmittingAttempt({
    isNewTask: true,
    task: {
      taskId: t1,
      workerId: w1,
      title: 'T1',
      stage: 1,
      stageRound: 1,
      maxStageRounds: 3,
      round: 1,
      maxTotalRounds: 12,
      humanPolicy: 'co_drive',
      status: 'active',
    },
    attempt: {
      attemptId: a1,
      taskId: t1,
      workerId: w1,
      round: 1,
      stage: 1,
      stageRound: 1,
      roundKind: 'initial',
      instruction: 'first',
      renderedPrompt: 'first',
      state: 'queued',
    },
  });

  const t2 = randomUUID();
  const a2 = randomUUID();
  assert.throws(
    () =>
      store.createTaskAndSubmittingAttempt({
        isNewTask: true,
        task: {
          taskId: t2,
          workerId: w1,
          title: 'T2',
          stage: 1,
          stageRound: 1,
          maxStageRounds: 3,
          round: 1,
          maxTotalRounds: 12,
          humanPolicy: 'co_drive',
          status: 'active',
        },
        attempt: {
          attemptId: a2,
          taskId: t2,
          workerId: w1,
          round: 1,
          stage: 1,
          stageRound: 1,
          roundKind: 'initial',
          instruction: 'second',
          renderedPrompt: 'second',
          state: 'submitting',
        },
      }),
    /worker-already-has-inflight-attempt/,
  );

  // Fencing token check (A6)
  const lease1 = store.acquireLease({ holderId: 'host-1', pid: process.pid, ttlMs: 5000 });
  assert.equal(lease1.acquired, true);
  assert.equal(lease1.leaseEpoch, 1);

  const denied = store.acquireLease({ holderId: 'host-2', pid: process.pid, ttlMs: 5000 });
  assert.equal(denied.acquired, false);

  // Advance clock past TTL -> host-2 overtakes lease
  clock += 6000;
  const lease2 = store.acquireLease({ holderId: 'host-2', pid: process.pid, ttlMs: 5000 });
  assert.equal(lease2.acquired, true);
  assert.equal(lease2.leaseEpoch, 2);

  // Deposed host-1 is fenced out
  assert.throws(
    () =>
      store.updateAttempt(
        a1,
        { state: 'running' },
        { leaseCtx: { holderId: 'host-1', leaseEpoch: lease1.leaseEpoch } },
      ),
    /reconciler-lease-lost/,
  );

  // Active host-2 succeeds
  const updated = store.updateAttempt(
    a1,
    { state: 'running' },
    { leaseCtx: { holderId: 'host-2', leaseEpoch: lease2.leaseEpoch } },
  );
  assert.equal(updated.state, 'running');
});

test('install-codex-hooks merges user hooks, sets Interrupt timeout=3, inspects trust, and uninstalls cleanly', (t) => {
  const codexHome = makeTempDir(t, 'chc-codex-home');
  const hooksPath = path.join(codexHome, 'hooks.json');
  const configPath = path.join(codexHome, 'config.toml');
  const reporterPath = fileURLToPath(new URL('./codex-hook-reporter.mjs', import.meta.url));

  // Seed pre-existing user Stop hook (e.g. goal-lite)
  fs.writeFileSync(
    hooksPath,
    JSON.stringify(
      {
        hooks: {
          Stop: [
            {
              hooks: [{ type: 'command', command: 'python user_stop.py', timeout: 10 }],
            },
          ],
        },
      },
      null,
      2,
    ),
  );

  const installRes = installCodexHooks({ codexHome, reporterScriptPath: reporterPath });
  assert.equal(installRes.installed, true);
  const installedJson = JSON.parse(fs.readFileSync(hooksPath, 'utf8'));
  assert.equal(installedJson.hooks.Stop[0].hooks.length, 2);
  assert.equal(installedJson.hooks.Stop[0].hooks[0].command, 'python user_stop.py');
  assert.equal(installedJson.hooks.Interrupt[0].hooks[0].timeout, 3);
  assert.equal(installedJson.hooks.PermissionRequest[0].matcher, '.*');

  // Trust Stop & PermissionRequest, disable Interrupt in config.toml
  const escapedHooksPath = hooksPath;
  fs.writeFileSync(
    configPath,
    [
      '[hooks.state]',
      `[hooks.state.'${escapedHooksPath}:stop:0:1']`,
      'trusted_hash = "sha256:abc"',
      'enabled = true',
      `[hooks.state.'${escapedHooksPath}:permission_request:0:0']`,
      'trusted_hash = "sha256:def"',
      `[hooks.state.'${escapedHooksPath}:interrupt:0:0']`,
      'trusted_hash = "sha256:ghi"',
      'enabled = false',
      '',
    ].join('\n'),
  );

  const inspected = inspectCodexHooks({ codexHome });
  assert.equal(inspected.events.Stop.configured, true);
  assert.equal(inspected.events.Stop.trusted, true);
  assert.equal(inspected.events.PermissionRequest.trusted, true);
  assert.equal(inspected.events.UserPromptSubmit.configured, true);
  assert.equal(inspected.events.UserPromptSubmit.trusted, false);
  assert.equal(inspected.events.Interrupt.trusted, false);

  // Uninstall keeps user's Stop hook intact
  const unRes = uninstallCodexHooks({ codexHome });
  assert.equal(unRes.uninstalled, true);
  assert.equal(unRes.removedFile, false);
  const afterUninstall = JSON.parse(fs.readFileSync(hooksPath, 'utf8'));
  assert.deepEqual(Object.keys(afterUninstall.hooks), ['Stop']);
  assert.equal(afterUninstall.hooks.Stop[0].hooks.length, 1);
  assert.equal(afterUninstall.hooks.Stop[0].hooks[0].command, 'python user_stop.py');
});

test('codex-hook-reporter ignores untracked sessions and writes immutable event files for tracked workers', (t) => {
  let store = null;
  const subagentRoot = makeTempDir(t, 'chc-hook-rep', () => store?.close());
  store = createSubagentStore({ rootDir: subagentRoot });

  const trackedId = randomUUID();
  const untrackedId = randomUUID();
  store.upsertWorker({ workerId: trackedId, name: 'Tracked', roots: ['D:\\proj'] });

  const reporterScript = fileURLToPath(new URL('./codex-hook-reporter.mjs', import.meta.url));

  const resUntracked = spawnSync(
    process.execPath,
    [reporterScript, '--event', 'Stop', '--home', subagentRoot],
    {
      input: JSON.stringify({
        session_id: untrackedId,
        turn_id: 't1',
        hook_event_name: 'Stop',
        last_assistant_message: 'ignored',
      }),
      encoding: 'utf8',
    },
  );
  assert.equal(resUntracked.status, 0);
  assert.equal(resUntracked.stdout.trim(), '{}');
  assert.equal(fs.existsSync(path.join(subagentRoot, 'events', untrackedId)), false);

  const resTracked = spawnSync(
    process.execPath,
    [reporterScript, '--event', 'Stop', '--home', subagentRoot],
    {
      input: JSON.stringify({
        session_id: trackedId,
        turn_id: 'turn-123',
        hook_event_name: 'Stop',
        stop_hook_active: false,
        last_assistant_message: 'Done!',
      }),
      encoding: 'utf8',
    },
  );
  assert.equal(resTracked.status, 0);
  assert.equal(resTracked.stdout.trim(), '{}');
  const workerEvDir = path.join(subagentRoot, 'events', trackedId.toLowerCase());
  const files = fs.readdirSync(workerEvDir).filter((f) => f.endsWith('.json'));
  assert.equal(files.length, 1);
  const evData = JSON.parse(fs.readFileSync(path.join(workerEvDir, files[0]), 'utf8'));
  assert.equal(evData.cliEvent, 'Stop');
  assert.equal(evData.payload.last_assistant_message, 'Done!');
});

test('subagent store migrates schema v1 -> v2 losslessly, excludes detached workers from tracked-workers, and paginates attempts', (t) => {
  let store = null;
  const root = makeTempDir(t, 'chc-sub-mig', () => store?.close());
  const dbPath = path.join(root, 'subagent.db');
  const w1 = randomUUID();
  const w2 = randomUUID();
  const t1 = randomUUID();
  const a1 = randomUUID();

  // Seed legacy v1 schema database
  const legacyDb = new Database(dbPath);
  legacyDb.exec(`
    CREATE TABLE meta (key TEXT PRIMARY KEY, value TEXT NOT NULL);
    CREATE TABLE workers (
      worker_id TEXT PRIMARY KEY,
      name TEXT,
      project_id TEXT,
      roots_json TEXT NOT NULL DEFAULT '[]',
      rollout_path TEXT,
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
      stage INTEGER NOT NULL DEFAULT 1,
      stage_title TEXT,
      stage_round INTEGER NOT NULL DEFAULT 0,
      max_stage_rounds INTEGER NOT NULL DEFAULT 3,
      round INTEGER NOT NULL DEFAULT 0,
      max_total_rounds INTEGER NOT NULL DEFAULT 12,
      pause_after_stage INTEGER NOT NULL DEFAULT 0,
      stages_json TEXT NOT NULL DEFAULT '[]',
      human_policy TEXT NOT NULL DEFAULT 'co_drive',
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
      owner_session TEXT,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL
    );
    CREATE TABLE consumed_events (event_file TEXT PRIMARY KEY, worker_id TEXT NOT NULL, event_type TEXT NOT NULL, turn_id TEXT, received_at TEXT NOT NULL, consumed_at TEXT NOT NULL);
    CREATE TABLE hook_health (event_name TEXT PRIMARY KEY, last_observed_at TEXT NOT NULL, last_worker_id TEXT, last_turn_id TEXT);
    CREATE TABLE reconciler_lease (id INTEGER PRIMARY KEY CHECK (id = 1), holder_pid INTEGER, holder_id TEXT, lease_epoch INTEGER NOT NULL DEFAULT 0, acquired_at INTEGER NOT NULL DEFAULT 0, expires_at INTEGER NOT NULL DEFAULT 0);
    INSERT INTO reconciler_lease (id) VALUES (1);
    INSERT INTO meta VALUES ('schema_version', '1');
    INSERT INTO workers VALUES ('${w1}', 'Legacy Worker', 'p1', '["D:\\\\proj"]', NULL, 'idle', 'co_drive', '2026-12-08T00:00:00.000Z', '2026-12-08T00:00:00.000Z');
    INSERT INTO tasks VALUES ('${t1}', '${w1}', 'Legacy Task', NULL, NULL, 'D:\\\\proj', 1, 'S1', 1, 3, 1, 12, 0, '[]', 'co_drive', 'completed', NULL, '2026-12-08T00:00:00.000Z', '2026-12-08T00:00:00.000Z');
    INSERT INTO attempts VALUES ('${a1}', '${t1}', '${w1}', 1, 1, 1, 'initial', 'do', 'do', NULL, NULL, 'q1', 'turn-legacy-1', 'accepted', 0, 0, '[]', '[]', NULL, 0, 'LEGACY-OK', NULL, 0, 1, 1, NULL, NULL, NULL, '2026-12-08T00:00:00.000Z', '2026-12-08T00:00:00.000Z');
  `);
  legacyDb.close();

  store = createSubagentStore({ rootDir: root });
  const ver = store.db.prepare("SELECT value FROM meta WHERE key = 'schema_version'").get()?.value;
  assert.equal(ver, '2');

  const migratedTask = store.getTask(t1);
  assert.equal(migratedTask.accessMode, 'write');
  assert.equal(migratedTask.stageAdvanceApproved, false);
  assert.equal(migratedTask.ownerSession, null);

  const migratedAttempt = store.getAttempt(a1);
  assert.equal(migratedAttempt.formalReply, 'LEGACY-OK');
  assert.equal(migratedAttempt.accessMode, 'write');

  // Detach w1 (has task history -> marked detached), then upsert w2: w1 must NOT return to tracked-workers.json
  store.detachWorker(w1);
  store.upsertWorker({ workerId: w2, name: 'Active W2', roots: ['D:\\proj'], ownerSession: 'agy-1' });
  const tracked = JSON.parse(fs.readFileSync(store.trackedWorkersPath, 'utf8'));
  assert.deepEqual(tracked.workerIds, [w2]);

  const byTurn = store.getAttemptsByMatchedTurnIds(w1, ['turn-legacy-1']);
  assert.equal(byTurn.get('turn-legacy-1')?.attemptId, a1);

  const page = store.listAttemptsForWorker(w1, { limit: 10, offset: 0 });
  assert.equal(page.totalCount, 1);
  assert.equal(page.hasMore, false);

  assert.equal(normalizeAccessMode('read_only'), 'read_only');
  assert.throws(() => normalizeAccessMode('invalid'), /invalid-access-mode/);
  assert.equal(normalizeOwnerSession('  agy-1 '), 'agy-1');
  assert.throws(() => normalizeOwnerSession('bad\nid'), /invalid-owner-session/);
});

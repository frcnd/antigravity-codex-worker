import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { createSubagentStore } from './subagent-store.mjs';
import { createSubagentEngine, extractAttemptIdFromPrompt } from './subagent-engine.mjs';
import { runOnDemandReconciler } from './subagent-reconciler.mjs';
import { checkRolloutTurnAborted } from './subagent-codex-adapter.mjs';

function makeTempDir(t, prefix, onCleanup = null) {
  const dir = path.join(os.tmpdir(), `${prefix}-${randomUUID()}`);
  fs.mkdirSync(dir, { recursive: true });
  t.after(() => {
    try { onCleanup?.(); } catch {}
    fs.rmSync(dir, { recursive: true, force: true });
  });
  return dir;
}

let hookEventSeq = 0;

function writeHookEvent(rootDir, workerId, cliEvent, payload, receivedAt = new Date().toISOString()) {
  const dir = path.join(rootDir, 'events', workerId.toLowerCase());
  fs.mkdirSync(dir, { recursive: true });
  const seq = String(++hookEventSeq).padStart(6, '0');
  const file = path.join(dir, `${String(Date.now()).padStart(15, '0')}-${seq}-${randomUUID()}.json`);
  fs.writeFileSync(
    file,
    JSON.stringify({ schemaVersion: 1, receivedAt, cliEvent, payload }) + '\n',
    'utf8',
  );
  return file;
}

function createMockHarness(t, { workerRoots = ['D:\\workspace\\proj'], compareRoots = null } = {}) {
  let store = null;
  const tempRoot = makeTempDir(t, 'chc-sub-eng', () => store?.close());
  const subagentRoot = path.join(tempRoot, 'subagent');
  const signalsDir = path.join(tempRoot, 'signals');
  let clock = 1_796_700_000_000;
  store = createSubagentStore({ rootDir: subagentRoot, now: () => clock });

  const threads = new Map();
  const enqueueLog = [];
  let enqueueImpl = null;
  let fullUsersMap = new Map();

  function addThread(id, { name = 'Test Thread', roots = workerRoots, rolloutPath = null } = {}) {
    threads.set(id, {
      sessionId: id,
      title: name,
      projectId: 'proj-1',
      roots,
      connection: { state: 'readable', rolloutPath },
      turns: [],
      queue: [],
    });
  }

  let catalogData = {
    projects: [{ id: 'proj-1', bindingProjectId: 'proj-1', name: 'Proj 1', roots: workerRoots }],
    models: [{ id: 'gpt-test', name: 'GPT Test', isDefault: true }],
  };
  let createSessionImpl = null;
  let forkPreviewImpl = null;
  let forkSessionImpl = null;
  let checkForkImpl = null;
  let listTurnsImpl = null;

  const adapter = {
    async listSessions() {
      return {
        sessions: [...threads.values()].map((th) => ({
          sessionId: th.sessionId,
          title: th.title,
          projectId: th.projectId,
          roots: th.roots,
          source: 'codex',
        })),
      };
    },
    async resolveSession(id) {
      const th = threads.get(id);
      if (!th) throw new Error('native-session-not-found');
      return th;
    },
    async getCatalog() {
      return catalogData;
    },
    async openDesktop(id) {
      return { status: 'launch-requested', threadId: id };
    },
    async createSession(input) {
      if (createSessionImpl) return createSessionImpl(input);
      const id = randomUUID();
      input.onIdentify?.({ sessionId: id, actualModel: input.modelId, firstTurnId: 'turn-init-1' });
      addThread(id, { name: input.prompt.slice(0, 40), roots: input.project?.roots ?? workerRoots });
      return { sessionId: id, actualModel: input.modelId, firstTurnStatus: 'completed', firstTurnError: null };
    },
    async forkPreview({ parentId }) {
      if (forkPreviewImpl) return forkPreviewImpl({ parentId });
      const th = threads.get(parentId);
      return {
        projectId: th?.projectId ?? 'proj-1',
        turns: [...(th?.turns ?? [])].reverse().filter((x) => x.status === 'completed').map((x) => ({ id: x.id, label: x.userText?.slice(0, 30) ?? x.id })),
      };
    },
    async forkSession(input) {
      if (forkSessionImpl) return forkSessionImpl(input);
      const id = randomUUID();
      const parent = threads.get(input.parentId);
      addThread(id, { name: `Fork of ${parent?.title ?? input.parentId}`, roots: parent?.roots ?? workerRoots });
      return { sessionId: id, actualModel: 'gpt-test', projectId: input.projectId, parentId: input.parentId };
    },
    async checkFork(input) {
      if (checkForkImpl) return checkForkImpl(input);
      return true;
    },
    async enqueueMessage({ threadId, message }) {
      enqueueLog.push({ threadId, message });
      if (enqueueImpl) return enqueueImpl({ threadId, message, thread: threads.get(threadId) });
      const queueId = randomUUID();
      const th = threads.get(threadId);
      th?.queue.push({ id: queueId, message });
      return { queueId, stdout: `Queued message ${queueId}` };
    },
    async listTurnsPage(threadId, { cursor = null, limit = 10, itemsView = 'summary' } = {}) {
      if (listTurnsImpl) return listTurnsImpl(threadId, { cursor, limit, itemsView });
      const th = threads.get(threadId);
      const turns = th ? [...th.turns].reverse() : [];
      const offset = cursor ? Number(cursor) : 0;
      const slice = turns.slice(offset, offset + limit);
      const next = offset + slice.length < turns.length ? String(offset + slice.length) : null;
      return { data: slice, nextCursor: next };
    },
    async listQueue(threadId) {
      const th = threads.get(threadId);
      return { data: th?.queue ?? [], nextCursor: null };
    },
    async readTurnFullUsers(threadId, turnId) {
      return fullUsersMap.get(`${threadId}:${turnId}`) ?? [];
    },
    checkRolloutAborted(rolloutPath, turnId) {
      return checkRolloutTurnAborted(rolloutPath, turnId);
    },
    inspectCapabilities({ hookHealth }) {
      return {
        canQueue: true,
        canReadStructuredHistory: true,
        canObserveLiveStatus: false,
        canInterruptNativeTurn: false,
        hooks: {
          Stop: { supported: true, configured: true, trusted: true, lastObservedAt: hookHealth?.Stop?.lastObservedAt ?? null },
          PermissionRequest: { supported: true, configured: true, trusted: true, lastObservedAt: hookHealth?.PermissionRequest?.lastObservedAt ?? null },
          UserPromptSubmit: { supported: true, configured: true, trusted: true, lastObservedAt: hookHealth?.UserPromptSubmit?.lastObservedAt ?? null },
          Interrupt: { supported: true, configured: true, trusted: true, lastObservedAt: hookHealth?.Interrupt?.lastObservedAt ?? null },
        },
      };
    },
  };

  const engine = createSubagentEngine({
    rootDir: subagentRoot,
    signalsDir,
    store,
    adapter,
    ...(compareRoots ? { compareRoots } : {}),
    now: () => clock,
    autoSpawnReconciler: false,
    turnPageSize: 2,
  });

  return {
    tempRoot,
    subagentRoot,
    signalsDir,
    store,
    adapter,
    engine,
    threads,
    enqueueLog,
    fullUsersMap,
    addThread,
    setEnqueueImpl: (fn) => { enqueueImpl = fn; },
    setCreateSessionImpl: (fn) => { createSessionImpl = fn; },
    setForkSessionImpl: (fn) => { forkSessionImpl = fn; },
    setCheckForkImpl: (fn) => { checkForkImpl = fn; },
    setListTurnsImpl: (fn) => { listTurnsImpl = fn; },
    advanceClock: (ms) => { clock += ms; },
  };
}

test('A1 & A2: standalone closed loop delivers authoritative formal history even when Stop #2 drops or mismatches candidate', async (t) => {
  const h = createMockHarness(t);
  const w1 = randomUUID();
  h.addThread(w1, { name: 'Standalone Worker' });
  await h.engine.manageSession({ action: 'attach', workerId: w1 });

  const sent = await h.engine.sendToWorker({
    workerId: w1,
    workspacePath: 'D:\\workspace\\proj',
    title: 'A1/A2 Test',
    objective: 'Verify standalone loop & dual stop mismatch recovery',
    acceptanceCriteria: 'Returns final formal reply',
    instruction: 'Run task A1',
  });
  assert.ok(sent.attemptId);
  assert.ok(sent.watchCommand);

  const turnId = randomUUID();
  const prompt = h.enqueueLog[0].message;

  // Hook UserPromptSubmit + Stop #1 (candidate A) while turn is NOT yet completed
  writeHookEvent(h.subagentRoot, w1, 'UserPromptSubmit', { session_id: w1, turn_id: turnId, prompt });
  writeHookEvent(h.subagentRoot, w1, 'Stop', {
    session_id: w1,
    turn_id: turnId,
    stop_hook_active: false,
    last_assistant_message: 'CANDIDATE-FIRST',
  });
  h.threads.get(w1).turns.push({
    id: turnId,
    status: 'interrupted', // still in progress in Desktop
    itemCount: 2,
    userMessages: [{ id: 'u1', text: prompt }],
    userText: prompt,
    assistantText: 'CANDIDATE-FIRST',
  });

  let st = await h.engine.getStatus({ attemptId: sent.attemptId });
  assert.equal(st.attempt.state, 'candidate_reported');
  assert.equal(st.attempt.matchedTurnId, turnId);

  // Stop #2 hook intentionally dropped! History reaches completed with formal answer B
  const turn = h.threads.get(w1).turns[0];
  turn.status = 'completed';
  turn.assistantText = 'FORMAL-SECOND';

  st = await h.engine.getStatus({ attemptId: sent.attemptId });
  assert.equal(st.attempt.state, 'result_available');
  assert.equal(st.attempt.formalReply, 'FORMAL-SECOND');
  assert.equal(st.attempt.warning, 'candidate-formal-mismatch');
  assert.equal(fs.existsSync(st.attempt.reportPath), true);
  assert.ok(fs.readFileSync(st.attempt.reportPath, 'utf8').includes('FORMAL-SECOND'));

  // Accept completes task
  const accepted = await h.engine.control({ action: 'accept', taskId: sent.taskId, note: 'Verified' });
  assert.equal(accepted.task.status, 'completed');
  assert.equal(accepted.attempt.state, 'accepted');
});

test('A3: uncertain submission or receipt persistence crash marks submission_unknown, blocks resend, and reconciles cleanly', async (t) => {
  const h = createMockHarness(t);
  const w1 = randomUUID();
  h.addThread(w1);
  await h.engine.manageSession({ action: 'attach', workerId: w1 });

  let droppedReplyOnce = false;
  h.setEnqueueImpl(({ thread }) => {
    const qid = randomUUID();
    thread.queue.push({ id: qid, message: h.enqueueLog.at(-1).message });
    if (!droppedReplyOnce) {
      droppedReplyOnce = true;
      throw new Error('transient-ipc-drop-after-enqueue');
    }
    return { queueId: qid };
  });

  await assert.rejects(
    h.engine.sendToWorker({
      workerId: w1,
      workspacePath: 'D:\\workspace\\proj',
      instruction: 'Do work once',
    }),
    /submission-outcome-unknown/,
  );
  assert.equal(h.enqueueLog.length, 1);

  // Attempting to resend to same worker MUST be blocked
  await assert.rejects(
    h.engine.sendToWorker({
      workerId: w1,
      workspacePath: 'D:\\workspace\\proj',
      instruction: 'Duplicate attempt',
    }),
    /pending-submission-needs-reconciliation/,
  );
  assert.equal(h.enqueueLog.length, 1);

  // Reconciler checks queue -> recovers queueId and promotes back to queued without resending
  const active = h.store.getActiveAttemptForWorker(w1);
  assert.equal(active.state, 'submission_unknown');
  const rec = await h.engine.reconcileAttempt(active.attemptId);
  assert.equal(rec.attempt.state, 'queued');
  assert.ok(rec.attempt.queueId);
  assert.equal(h.enqueueLog.length, 1);
});

test('A4: mid-turn approval and steering work with co-driving and trigger pre-next-dispatch human re-check', async (t) => {
  const h = createMockHarness(t);
  const w1 = randomUUID();
  h.addThread(w1);
  await h.engine.manageSession({ action: 'attach', workerId: w1 });

  const sent = await h.engine.sendToWorker({
    workerId: w1,
    workspacePath: 'D:\\workspace\\proj',
    instruction: 'Build model in light grey',
  });
  const turnId = randomUUID();
  const prompt = h.enqueueLog[0].message;

  writeHookEvent(h.subagentRoot, w1, 'UserPromptSubmit', { session_id: w1, turn_id: turnId, prompt });
  writeHookEvent(h.subagentRoot, w1, 'PermissionRequest', {
    session_id: w1,
    turn_id: turnId,
    tool_name: 'Bash',
    tool_input: { command: 'blender --background', description: 'Render' },
  });

  let st = await h.engine.getStatus({ attemptId: sent.attemptId });
  assert.equal(st.attempt.approvalRequestCount, 1);
  assert.equal(st.attempt.humanParticipated, false);
  assert.equal(st.latestSignal.status, 'waiting_approval');

  // Human steers mid-turn WITHOUT UserPromptSubmit hook (tests fallback via readTurnFullUsers)
  h.fullUsersMap.set(`${w1}:${turnId}`, [
    { id: 'u1', text: prompt },
    { id: 'u2', text: 'Keep dark grey body, adjust lighting only.' },
  ]);
  h.threads.get(w1).turns.push({
    id: turnId,
    status: 'completed',
    itemCount: 2,
    userMessages: [{ id: 'u1', text: prompt }],
    userText: prompt,
    assistantText: 'Updated lighting, kept dark grey body.',
  });

  st = await h.engine.getStatus({ attemptId: sent.attemptId });
  assert.equal(st.attempt.state, 'result_available');
  assert.equal(st.attempt.humanParticipated, true);
  assert.equal(st.attempt.humanContextDelta.length, 1);
  assert.ok(st.attempt.humanContextDelta[0].text.includes('dark grey'));

  // Now during AGY verification, human sends a brand-new follow-up turn in Desktop!
  const humanTurnId = randomUUID();
  h.threads.get(w1).turns.push({
    id: humanTurnId,
    status: 'completed',
    itemCount: 2,
    userMessages: [{ id: 'u3', text: 'Also add rim light.' }],
    userText: 'Also add rim light.',
    assistantText: 'Rim light added.',
  });

  // Pre-next-dispatch human re-check must catch the new human turn and require acknowledgment
  await assert.rejects(
    h.engine.sendToWorker({
      taskId: sent.taskId,
      roundKind: 'rework',
      instruction: 'Rework lighting',
    }),
    /human-context-requires-review/,
  );

  // After acknowledging human context, rework proceeds cleanly
  const round2 = await h.engine.sendToWorker({
    taskId: sent.taskId,
    roundKind: 'rework',
    instruction: 'Rework lighting keeping rim light',
    acknowledgeHumanContext: true,
  });
  assert.equal(round2.round, 2);
});

test('A5: paginated backward scan recovers exact Attempt across >1 page of newer human turns and ignores quoted header traps', async (t) => {
  const h = createMockHarness(t);
  const w1 = randomUUID();
  h.addThread(w1);
  await h.engine.manageSession({ action: 'attach', workerId: w1 });

  const sent = await h.engine.sendToWorker({
    workerId: w1,
    workspacePath: 'D:\\workspace\\proj',
    instruction: 'Original task A5',
  });
  const promptA = h.enqueueLog[0].message;

  assert.equal(extractAttemptIdFromPrompt(`Quoted earlier: ${promptA}`), null);

  // Turn A (older) + 3 newer human turns including a quoted header trap
  h.threads.get(w1).turns.push(
    {
      id: 'turn-A',
      status: 'completed',
      itemCount: 2,
      userMessages: [{ id: 'u1', text: promptA }],
      userText: promptA,
      assistantText: 'ANSWER-A5',
    },
    {
      id: 'turn-B',
      status: 'completed',
      itemCount: 2,
      userMessages: [{ id: 'u2', text: `Please analyze this quoted header:\n[AGY-SUBAGENT attempt=${sent.attemptId}]` }],
      userText: `Please analyze this quoted header:\n[AGY-SUBAGENT attempt=${sent.attemptId}]`,
      assistantText: 'TRAP-ANSWER-B',
    },
    {
      id: 'turn-C',
      status: 'completed',
      itemCount: 2,
      userMessages: [{ id: 'u3', text: 'Followup C' }],
      userText: 'Followup C',
      assistantText: 'ANSWER-C',
    },
    {
      id: 'turn-D',
      status: 'completed',
      itemCount: 2,
      userMessages: [{ id: 'u4', text: 'Followup D' }],
      userText: 'Followup D',
      assistantText: 'ANSWER-D',
    },
  );

  // Cold reconcile with zero hook events across pageSize=2 (2 pages)
  const res = await h.engine.reconcileAttempt(sent.attemptId);
  assert.equal(res.attempt.state, 'result_available');
  assert.equal(res.attempt.matchedTurnId, 'turn-A');
  assert.equal(res.attempt.formalReply, 'ANSWER-A5');
  assert.equal(res.attempt.newerHumanTurns.length, 3);
});

test('A6: regenerates missing report & signal after DB crash and runs on-demand reconciler loop to idle drain', async (t) => {
  const h = createMockHarness(t);
  const w1 = randomUUID();
  h.addThread(w1);
  await h.engine.manageSession({ action: 'attach', workerId: w1 });

  const sent = await h.engine.sendToWorker({
    workerId: w1,
    workspacePath: 'D:\\workspace\\proj',
    instruction: 'Crash recovery test',
  });
  const prompt = h.enqueueLog[0].message;
  h.threads.get(w1).turns.push({
    id: 'turn-crash',
    status: 'completed',
    itemCount: 2,
    userMessages: [{ id: 'u1', text: prompt }],
    userText: prompt,
    assistantText: 'RECOVERED-OK',
  });

  // Run on-demand reconciler directly (simulating fresh process recovery)
  const recExit = await runOnDemandReconciler({
    rootDir: h.subagentRoot,
    signalsDir: h.signalsDir,
    pollMs: 100,
    idleGraceMs: 120,
    adapter: h.adapter,
  });
  assert.equal(recExit.exited, 'idle-drained');

  const sigFile = path.join(h.signalsDir, `${sent.attemptId}.json`);
  const repFile = path.join(h.subagentRoot, 'reports', `${sent.attemptId}.md`);
  assert.equal(fs.existsSync(sigFile), true);
  assert.equal(fs.existsSync(repFile), true);

  // Simulate crash right after DB commit by deleting report & signal and marking report_written=0
  fs.rmSync(sigFile, { force: true });
  fs.rmSync(repFile, { force: true });
  h.store.db.prepare('UPDATE attempts SET report_written = 0, signal_synced_seq = 0 WHERE attempt_id = ?').run(sent.attemptId);

  const statusAfter = await h.engine.getStatus({ attemptId: sent.attemptId });
  assert.equal(statusAfter.attempt.reportWritten, true);
  assert.equal(fs.existsSync(sigFile), true);
  assert.equal(fs.existsSync(repFile), true);

  // Verify ensureReconcilerRunning writes fresh startup heartbeat to prevent false reconciler_stale
  const hbPath = path.join(h.signalsDir, '_reconciler-heartbeat.json');
  fs.writeFileSync(hbPath, JSON.stringify({ updatedAt: new Date(Date.now() - 120000).toISOString() }));
  const spawnStubEngine = createSubagentEngine({
    rootDir: h.subagentRoot,
    signalsDir: h.signalsDir,
    store: h.store,
    adapter: h.adapter,
    autoSpawnReconciler: true,
    spawnReconciler: () => ({ spawned: true, pid: 99999 }),
  });
  const sent2 = await spawnStubEngine.sendToWorker({
    workerId: w1,
    workspacePath: 'D:\\workspace\\proj',
    instruction: 'Heartbeat test',
  });
  assert.ok(sent2.attemptId);
  const hbAfter = JSON.parse(fs.readFileSync(hbPath, 'utf8'));
  assert.ok(Date.now() - Date.parse(hbAfter.updatedAt) < 10000);
});

test('A7 & A8: multi-worker runs concurrently, oversized >20KB report is lossless, and summary history stays clean', async (t) => {
  const h = createMockHarness(t);
  const w1 = randomUUID();
  const w2 = randomUUID();
  h.addThread(w1, { name: 'W1' });
  h.addThread(w2, { name: 'W2' });
  await h.engine.manageSession({ action: 'attach', workerId: w1 });
  await h.engine.manageSession({ action: 'attach', workerId: w2 });

  // Oversized > 20KB instruction triggers handoff file
  const hugeInstruction = 'X'.repeat(22000);
  const s1 = await h.engine.sendToWorker({
    workerId: w1,
    workspacePath: 'D:\\workspace\\proj',
    instruction: hugeInstruction,
  });
  assert.ok(s1.handoffPath && fs.existsSync(s1.handoffPath));

  // Second concurrent send on same worker fails; on w2 succeeds
  await assert.rejects(
    h.engine.sendToWorker({ workerId: w1, workspacePath: 'D:\\workspace\\proj', instruction: 'blocked' }),
    /worker-already-has-inflight-attempt/,
  );
  const s2 = await h.engine.sendToWorker({
    workerId: w2,
    workspacePath: 'D:\\workspace\\proj',
    instruction: 'parallel on w2',
  });
  assert.ok(s2.attemptId);
  assert.ok(s2.workspaceConflictWarning?.includes(w1));

  // Oversized 30KB formal reply saved losslessly while signal excerpt is bounded
  const hugeReply = 'FINAL-ANSWER-' + 'Y'.repeat(30000) + '-TAIL';
  const prompt1 = h.enqueueLog[0].message;
  h.threads.get(w1).turns.push({
    id: 'turn-huge',
    status: 'completed',
    itemCount: 2,
    userMessages: [{ id: 'u1', text: prompt1 }],
    userText: prompt1,
    assistantText: hugeReply,
  });

  const st1 = await h.engine.getStatus({ attemptId: s1.attemptId });
  assert.equal(st1.attempt.state, 'result_available');
  assert.equal(st1.latestSignal.truncated, true);
  assert.ok(st1.latestSignal.replyExcerpt.length < hugeReply.length);
  const reportText = fs.readFileSync(st1.attempt.reportPath, 'utf8');
  assert.ok(reportText.includes(hugeReply));

  const hist = await h.engine.readHistory({ workerId: w1, count: 2 });
  assert.equal(hist.itemsView, 'summary');
  assert.equal(hist.turns.length, 1);
  assert.equal(hist.turns[0].assistantText, hugeReply);
});

test('A9 & A10: distinguishes running interrupted status from true abort, and emits queued_waiting desktop hint', async (t) => {
  const h = createMockHarness(t);
  const w1 = randomUUID();
  const rolloutPath = path.join(h.tempRoot, 'rollout.jsonl');
  fs.writeFileSync(rolloutPath, '', 'utf8');
  h.addThread(w1, { rolloutPath });
  await h.engine.manageSession({ action: 'attach', workerId: w1 });

  const sent = await h.engine.sendToWorker({
    workerId: w1,
    workspacePath: 'D:\\workspace\\proj',
    instruction: 'A9/A10 test',
  });

  // A10: queued past queuedAlertSeconds (45s) -> emits non-terminal queued_waiting with codex:// URI
  h.advanceClock(50000);
  let st = await h.engine.getStatus({ attemptId: sent.attemptId });
  assert.equal(st.attempt.state, 'queued');
  assert.equal(st.latestSignal.status, 'queued_waiting');
  assert.equal(st.latestSignal.openDesktopUri, `codex://threads/${w1}`);
  assert.equal(h.enqueueLog.length, 1);

  // A9 Part 1: independent app-server reports status='interrupted' while Desktop turn is running (no Interrupt hook, no turn_aborted in rollout)
  const prompt = h.enqueueLog[0].message;
  h.threads.get(w1).queue.length = 0;
  h.threads.get(w1).turns.push({
    id: 'turn-run',
    status: 'interrupted',
    itemCount: 1,
    userMessages: [{ id: 'u1', text: prompt }],
    userText: prompt,
    assistantText: '',
  });
  st = await h.engine.getStatus({ attemptId: sent.attemptId });
  assert.equal(st.attempt.state, 'running');
  assert.equal(st.attempt.matchedTurnId, 'turn-run');

  // A9 Part 2: rollout receives turn_aborted -> accurately transitions to aborted
  fs.appendFileSync(
    rolloutPath,
    JSON.stringify({ type: 'event_msg', payload: { type: 'turn_aborted', turn_id: 'turn-run', reason: 'interrupted' } }) + '\n',
  );
  st = await h.engine.getStatus({ attemptId: sent.attemptId });
  assert.equal(st.attempt.state, 'aborted');
});

test('P2-1: parallel workspace conflict grading distinguishes read_only, mixed, same_repo, write_conflict, and optional hard block', async (t) => {
  const compareStub = (left, right) => {
    const l = Array.isArray(left) ? left[0] : left;
    const r = Array.isArray(right) ? right[0] : right;
    if (l === r) return 'same-worktree';
    if (String(l).startsWith('D:\\repo') && String(r).startsWith('D:\\repo')) return 'same-repo';
    return 'cross-project';
  };
  const h = createMockHarness(t, { workerRoots: ['D:\\repo\\wt1'], compareRoots: compareStub });
  const w1 = randomUUID();
  const w2 = randomUUID();
  const w3 = randomUUID();
  const w4 = randomUUID();
  h.addThread(w1, { roots: ['D:\\repo\\wt1'] });
  h.addThread(w2, { roots: ['D:\\repo\\wt1'] });
  h.addThread(w3, { roots: ['D:\\repo\\wt1'] });
  h.addThread(w4, { roots: ['D:\\repo\\wt2'] });
  await h.engine.manageSession({ action: 'attach', workerId: w1 });
  await h.engine.manageSession({ action: 'attach', workerId: w2 });
  await h.engine.manageSession({ action: 'attach', workerId: w3 });
  await h.engine.manageSession({ action: 'attach', workerId: w4 });

  // read_only + read_only on same-worktree -> level='none', warning=null
  const r1 = await h.engine.sendToWorker({
    workerId: w1,
    workspacePath: 'D:\\repo\\wt1',
    accessMode: 'read_only',
    instruction: 'Review module A',
  });
  assert.equal(r1.accessMode, 'read_only');
  assert.equal(r1.workspaceConflict.level, 'none');
  assert.ok(h.enqueueLog[0].message.includes('mode=read_only'));

  const r2 = await h.engine.sendToWorker({
    workerId: w2,
    workspacePath: 'D:\\repo\\wt1',
    accessMode: 'read_only',
    instruction: 'Review module B',
  });
  assert.equal(r2.workspaceConflict.level, 'none');
  assert.equal(r2.workspaceConflictWarning, null);
  assert.equal(r2.workspaceConflict.peers.length, 1);

  // write alongside read_only -> read_write_advisory
  const wOnSame = await h.engine.sendToWorker({
    workerId: w3,
    workspacePath: 'D:\\repo\\wt1',
    accessMode: 'write',
    instruction: 'Modify module C',
  });
  assert.equal(wOnSame.workspaceConflict.level, 'read_write_advisory');
  assert.ok(wOnSame.workspaceConflictWarning.startsWith('workspace-read-write-advisory:'));

  // write on different worktree of same git repo -> same_repo_advisory
  const wOtherWt = await h.engine.sendToWorker({
    workerId: w4,
    workspacePath: 'D:\\repo\\wt2',
    accessMode: 'write',
    instruction: 'Modify in wt2',
  });
  assert.equal(wOtherWt.workspaceConflict.level, 'same_repo_advisory');
  assert.ok(wOtherWt.workspaceConflictWarning.startsWith('workspace-same-repo-write-advisory:'));

  const env = await h.engine.inspectEnvironment({ workspacePath: 'D:\\repo\\wt1' });
  assert.equal(env.workspaceConcurrency.activeReadOnlyWorkers, 2);
  assert.equal(env.workspaceConcurrency.activeWriteWorkers, 2);

  // Enable hard block on write_conflict
  await h.engine.control({ action: 'update_config', configPatch: { blockParallelWriteConflict: true } });
  await h.engine.control({ action: 'detach_supervision', taskId: r1.taskId });
  await assert.rejects(
    h.engine.sendToWorker({
      workerId: w1,
      workspacePath: 'D:\\repo\\wt1',
      accessMode: 'write',
      instruction: 'Blocked write conflict',
    }),
    /workspace-write-conflict/,
  );

  // Explicit allowWriteConflict overrides block
  const allowed = await h.engine.sendToWorker({
    workerId: w1,
    workspacePath: 'D:\\repo\\wt1',
    accessMode: 'write',
    allowWriteConflict: true,
    instruction: 'Explicitly allowed write',
  });
  assert.equal(allowed.workspaceConflict.level, 'write_conflict');
});

test('P2-2: spawn/fork hardening and dual-budget multi-stage checkpoints & atomic rollback', async (t) => {
  const h = createMockHarness(t);

  // spawn captures onIdentify, modelId, ownerSession, and rejects model-not-found
  h.setCreateSessionImpl(async ({ modelId }) => ({
    sessionId: randomUUID(),
    actualModel: modelId,
    firstTurnStatus: 'unconfirmed',
    firstTurnError: 'model-not-found',
  }));
  await assert.rejects(
    h.engine.manageSession({
      action: 'spawn',
      workspacePath: 'D:\\workspace\\proj',
      modelId: 'bad-model',
      prompt: 'hi',
      confirmUserApproved: true,
    }),
    /codex-model-not-found/,
  );

  h.setCreateSessionImpl(null);
  const spawned = await h.engine.manageSession({
    action: 'spawn',
    workspacePath: 'D:\\workspace\\proj',
    modelId: 'gpt-test',
    prompt: 'Init spawned worker',
    name: 'Spawned Worker',
    ownerSession: 'agy-main',
    confirmUserApproved: true,
  });
  assert.equal(spawned.worker.modelId, 'gpt-test');
  assert.equal(spawned.worker.ownerSession, 'agy-main');
  assert.equal(spawned.creation.firstTurnId, 'turn-init-1');

  const w1 = spawned.worker.workerId;
  // Multi-stage dual-budget lifecycle
  const s1r1 = await h.engine.sendToWorker({
    workerId: w1,
    workspacePath: 'D:\\workspace\\proj',
    title: 'Multi-Stage Feature',
    stageTitle: 'Stage 1',
    maxStageRounds: 2,
    maxTotalRounds: 4,
    pauseAfterStage: true,
    ownerSession: 'agy-main',
    instruction: 'Do S1R1',
  });
  assert.equal(s1r1.budget.stageRoundsRemaining, 1);

  // Cannot accept or checkpoint while in-flight
  await assert.rejects(
    h.engine.control({ action: 'accept', taskId: s1r1.taskId, ownerSession: 'agy-main' }),
    /cannot-accept-while-inflight/,
  );
  await assert.rejects(
    h.engine.control({ action: 'pause_checkpoint', taskId: s1r1.taskId, ownerSession: 'agy-main' }),
    /cannot-checkpoint-while-inflight/,
  );

  h.threads.get(w1).turns.push({
    id: 'turn-s1r1',
    status: 'completed',
    userMessages: [{ id: 'u1', text: h.enqueueLog.at(-1).message }],
    userText: h.enqueueLog.at(-1).message,
    assistantText: 'S1R1-DONE',
  });
  await h.engine.getStatus({ attemptId: s1r1.attemptId });

  // Fork from completed turn records lineage & forkVerified
  const forked = await h.engine.manageSession({
    action: 'fork',
    workerId: w1,
    lastTurnId: 'turn-s1r1',
    ownerSession: 'agy-main',
    confirmUserApproved: true,
  });
  assert.equal(forked.worker.parentWorkerId, w1);
  assert.equal(forked.worker.forkedFromTurnId, 'turn-s1r1');
  assert.equal(forked.fork.forkVerified, true);

  // Rework S1R2
  const s1r2 = await h.engine.sendToWorker({
    taskId: s1r1.taskId,
    roundKind: 'rework',
    ownerSession: 'agy-main',
    instruction: 'Do S1R2',
  });
  assert.equal(s1r2.stageRound, 2);
  h.threads.get(w1).turns.push({
    id: 'turn-s1r2',
    status: 'completed',
    userMessages: [{ id: 'u2', text: h.enqueueLog.at(-1).message }],
    userText: h.enqueueLog.at(-1).message,
    assistantText: 'S1R2-DONE',
  });
  await h.engine.getStatus({ attemptId: s1r2.attemptId });

  // S1R3 rework blocked by maxStageRounds=2
  await assert.rejects(
    h.engine.sendToWorker({
      taskId: s1r1.taskId,
      roundKind: 'rework',
      ownerSession: 'agy-main',
      instruction: 'Exceeds stage budget',
    }),
    /max-stage-rounds-reached/,
  );

  // pause_checkpoint + blocked next_stage -> approve via update_task -> next_stage S2R1
  const cp = await h.engine.control({ action: 'pause_checkpoint', taskId: s1r1.taskId, ownerSession: 'agy-main', note: 'S1 ready' });
  assert.equal(cp.task.status, 'paused_checkpoint');

  await assert.rejects(
    h.engine.sendToWorker({
      taskId: s1r1.taskId,
      roundKind: 'next_stage',
      ownerSession: 'agy-main',
      instruction: 'Unapproved advance',
    }),
    /stage-checkpoint-requires-approval/,
  );

  await h.engine.control({ action: 'update_task', taskId: s1r1.taskId, approveStageAdvance: true, ownerSession: 'agy-main' });

  // Test atomic notSubmitted rollback on next_stage
  h.setEnqueueImpl(() => {
    throw Object.assign(new Error('cli-missing'), { notSubmitted: true });
  });
  await assert.rejects(
    h.engine.sendToWorker({
      taskId: s1r1.taskId,
      roundKind: 'next_stage',
      stageTitle: 'Stage 2',
      ownerSession: 'agy-main',
      instruction: 'Fail before submit',
    }),
    /cli-missing/,
  );
  const rolledBackTask = h.store.getTask(s1r1.taskId);
  assert.equal(rolledBackTask.stage, 1);
  assert.equal(rolledBackTask.round, 2);
  assert.equal(rolledBackTask.stageAdvanceApproved, true);

  h.setEnqueueImpl(null);
  const s2r1 = await h.engine.sendToWorker({
    taskId: s1r1.taskId,
    roundKind: 'next_stage',
    stageTitle: 'Stage 2',
    stageCompletionNote: 'Stage 1 verified',
    ownerSession: 'agy-main',
    instruction: 'Do S2R1',
  });
  assert.equal(s2r1.stage, 2);
  assert.equal(s2r1.stageRound, 1);
  assert.equal(s2r1.round, 3);
  h.threads.get(w1).turns.push({
    id: 'turn-s2r1',
    status: 'completed',
    userMessages: [{ id: 'u3', text: h.enqueueLog.at(-1).message }],
    userText: h.enqueueLog.at(-1).message,
    assistantText: 'S2R1-DONE',
  });
  await h.engine.getStatus({ attemptId: s2r1.attemptId });
  const done = await h.engine.control({ action: 'accept', taskId: s1r1.taskId, ownerSession: 'agy-main', note: 'All stages done' });
  assert.equal(done.task.status, 'completed');
});

test('P2-3: codex_worker_history cursor pagination, local reports priority, fallback, 4-layer report & chunk slicing', async (t) => {
  const h = createMockHarness(t);
  const w1 = randomUUID();
  h.addThread(w1);
  await h.engine.manageSession({ action: 'attach', workerId: w1 });

  const hugeWithHeading = 'HEAD-MARKER\n## 1. Executive Summary\nInside reply heading!\n' + 'M'.repeat(16000) + '\nTAIL-MARKER';
  const sentIds = [];
  for (let i = 1; i <= 3; i += 1) {
    const sent = await h.engine.sendToWorker({
      workerId: w1,
      workspacePath: 'D:\\workspace\\proj',
      instruction: `Task ${i}`,
    });
    sentIds.push(sent);
    const body = i === 2 ? hugeWithHeading : `Reply ${i}`;
    h.threads.get(w1).turns.push({
      id: `turn-h-${i}`,
      status: 'completed',
      userMessages: [{ id: `u-${i}`, text: h.enqueueLog.at(-1).message }],
      userText: h.enqueueLog.at(-1).message,
      assistantText: body,
    });
    await h.engine.getStatus({ attemptId: sent.attemptId });
  }

  // getStatus bounds large reply by default, and returns verbatim when includeFullReply=true
  const boundedStatus = await h.engine.getStatus({ attemptId: sentIds[1].attemptId });
  assert.equal(boundedStatus.attempt.formalReplyTruncated, true);
  assert.ok(boundedStatus.attempt.formalReply.includes('HEAD-MARKER'));
  assert.ok(boundedStatus.attempt.formalReply.includes('TAIL-MARKER'));
  const fullStatus = await h.engine.getStatus({ attemptId: sentIds[1].attemptId, includeFullReply: true });
  assert.equal(fullStatus.attempt.formalReply, hugeWithHeading);

  // Hybrid auto mode with cursor pagination + local archive priority
  const p1 = await h.engine.readHistory({ workerId: w1, count: 2, source: 'auto' });
  assert.equal(p1.turns.length, 2);
  assert.equal(p1.hasMore, true);
  assert.ok(p1.archiveHitsCount >= 1);
  assert.equal(p1.turns[0].assistantText, hugeWithHeading);

  const p2 = await h.engine.readHistory({ workerId: w1, count: 2, cursor: p1.nextCursor, source: 'auto' });
  assert.equal(p2.turns.length, 1);
  assert.equal(p2.hasMore, false);
  assert.equal(p2.turns[0].turnId, 'turn-h-1');

  // Offline / app-server failure falls back to local reports
  h.setListTurnsImpl(async () => {
    throw new Error('app-server-offline');
  });
  const offlineFallback = await h.engine.readHistory({ workerId: w1, count: 2, source: 'auto' });
  assert.equal(offlineFallback.source, 'local_reports_fallback');
  assert.equal(offlineFallback.turns.length, 2);

  // source='reports' uses local:<offset> without hitting app-server
  const localP1 = await h.engine.readHistory({ workerId: w1, count: 2, source: 'reports' });
  assert.equal(localP1.nextCursor, 'local:2');
  const localP2 = await h.engine.readHistory({ workerId: w1, count: 2, cursor: localP1.nextCursor, source: 'reports' });
  assert.equal(localP2.turns.length, 1);
  assert.equal(localP2.hasMore, false);

  // Single-report chunked slicing
  const chunk1 = await h.engine.readHistory({
    attemptId: sentIds[1].attemptId,
    section: 'formal_reply',
    charOffset: 0,
    charLimit: 5000,
  });
  assert.equal(chunk1.hasMore, true);
  assert.equal(chunk1.content.length, 5000);
  const chunk2 = await h.engine.readHistory({
    attemptId: sentIds[1].attemptId,
    section: 'formal_reply',
    charOffset: chunk1.nextCharOffset,
    charLimit: 20000,
  });
  assert.equal(chunk2.hasMore, false);
  assert.ok(chunk2.content.includes('TAIL-MARKER'));
});

test('P2-4: ownerSession isolation, release_owner, forceTakeover, and deferred Interrupt hook matching', async (t) => {
  const h = createMockHarness(t);
  const w1 = randomUUID();
  h.addThread(w1);
  await h.engine.manageSession({ action: 'attach', workerId: w1, ownerSession: 'agy-A' });

  const s1 = await h.engine.sendToWorker({
    workerId: w1,
    workspacePath: 'D:\\workspace\\proj',
    ownerSession: 'agy-A',
    instruction: 'Run long command',
  });

  // AGY-B and anonymous callers cannot hijack task or worker
  await assert.rejects(
    h.engine.control({ action: 'cancel', taskId: s1.taskId, ownerSession: 'agy-B' }),
    /task-owner-mismatch/,
  );
  await assert.rejects(
    h.engine.control({ action: 'cancel', taskId: s1.taskId }),
    /task-owner-mismatch/,
  );
  // Read-only status remains allowed for AGY-B
  const roStatus = await h.engine.getStatus({ attemptId: s1.attemptId, ownerSession: 'agy-B' });
  assert.equal(roStatus.ownedByCaller, false);

  // Missed UserPromptSubmit -> Interrupt arrives BEFORE matchedTurnId is bound -> deferred until scan matches turn!
  const turnIntId = 'turn-deferred-int';
  const prompt = h.enqueueLog[0].message;
  writeHookEvent(h.subagentRoot, w1, 'Interrupt', {
    session_id: w1,
    turn_id: turnIntId,
    hook_event_name: 'Interrupt',
  });
  h.threads.get(w1).turns.push({
    id: turnIntId,
    status: 'interrupted',
    userMessages: [
      { id: 'u1', text: prompt },
      { id: 'u-abort', text: '<turn_aborted>\nThe user interrupted the previous turn.\n</turn_aborted>' },
    ],
    userText: prompt,
    assistantText: '',
  });

  const aborted = await h.engine.getStatus({ attemptId: s1.attemptId, ownerSession: 'agy-A' });
  assert.equal(aborted.attempt.state, 'aborted');
  assert.equal(aborted.attempt.matchedTurnId, turnIntId);
  assert.equal(aborted.abortSource, 'Interrupt_hook');
  assert.equal(aborted.attempt.humanParticipated, false);

  // Even while task is paused_guard (unfinished), AGY-B cannot start a new task on w1 without forceTakeover
  await assert.rejects(
    h.engine.sendToWorker({
      workerId: w1,
      workspacePath: 'D:\\workspace\\proj',
      ownerSession: 'agy-B',
      instruction: 'Steal worker',
    }),
    /worker-owned-by-other-session/,
  );

  // AGY-A cancels & releases owner -> AGY-B can now claim cleanly; or AGY-B can forceTakeover
  await h.engine.control({ action: 'cancel', taskId: s1.taskId, ownerSession: 'agy-A' });
  await h.engine.control({ action: 'release_owner', workerId: w1, ownerSession: 'agy-A' });

  const s2 = await h.engine.sendToWorker({
    workerId: w1,
    workspacePath: 'D:\\workspace\\proj',
    ownerSession: 'agy-B',
    instruction: 'Owned by AGY-B now',
  });
  assert.equal(s2.ownerSession, 'agy-B');

  h.threads.get(w1).turns.push({
    id: 'turn-b-1',
    status: 'completed',
    userMessages: [{ id: 'u2', text: h.enqueueLog[1].message }],
    userText: h.enqueueLog[1].message,
    assistantText: 'B-DONE',
  });
  await h.engine.getStatus({ attemptId: s2.attemptId });

  // AGY-C takes over with forceTakeover=true
  const s3 = await h.engine.sendToWorker({
    taskId: s2.taskId,
    roundKind: 'rework',
    ownerSession: 'agy-C',
    forceTakeover: true,
    instruction: 'Take over for AGY-C',
  });
  assert.equal(s3.takenOverFrom, 'agy-B');
  const a3 = h.store.getAttempt(s3.attemptId);
  assert.ok(a3.warning.includes('owner-taken-over-from:agy-B'));
});

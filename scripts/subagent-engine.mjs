import fs from 'node:fs';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { atomic } from './atomic-json.mjs';
import { compareProjectRoots } from './project-identity.mjs';
import {
  createSubagentStore,
  defaultSubagentRoot,
  atomicText,
  IN_FLIGHT_ATTEMPT_STATES,
  normalizeAccessMode,
  normalizeOwnerSession,
} from './subagent-store.mjs';
import { createCodexAdapter } from './subagent-codex-adapter.mjs';
import {
  GLOBAL_SUBAGENT_SIGNALS_ROOT,
  HEARTBEAT_FILENAME,
} from './subagent-watch.mjs';

const WORKSPACE_COMPATIBLE_RELATIONS = new Set(['same-worktree', 'same-repo', 'overlap']);
const TERMINAL_TASK_STATUSES = new Set(['completed', 'cancelled']);
const HEADER_START_RE = /^\uFEFF?\s*\[AGY-SUBAGENT\s+attempt=([a-f0-9-]{36})\b/i;
const FORMAL_REPLY_START_MARKER = '<!-- SUBAGENT_FORMAL_REPLY_START -->';
const FORMAL_REPLY_END_MARKER = '<!-- SUBAGENT_FORMAL_REPLY_END -->';
const VALID_REPORT_SECTIONS = new Set(['all', 'formal_reply', 'summary', 'human_delta']);
const VALID_HISTORY_SOURCES = new Set(['auto', 'reports', 'native']);

function makeError(code, extra = {}) {
  const err = new Error(code);
  err.code = code;
  Object.assign(err, extra);
  return err;
}

export function makeSubagentHeader({
  attemptId,
  taskId,
  stage = 1,
  stageRound = 1,
  maxStageRounds = 3,
  round = 1,
  maxTotalRounds = 12,
  accessMode = 'write',
}) {
  return `[AGY-SUBAGENT attempt=${attemptId} task=${taskId} stage=${stage} sround=${stageRound}/${maxStageRounds} round=${round}/${maxTotalRounds} mode=${accessMode}]`;
}

/**
 * Strictly extract attemptId only when the header appears at the very start of the prompt.
 * Prevents false matches when a user later quotes or discusses an earlier prompt.
 */
export function extractAttemptIdFromPrompt(text) {
  if (typeof text !== 'string' || !text) return null;
  const match = HEADER_START_RE.exec(text);
  return match ? match[1].toLowerCase() : null;
}

function defaultWatchScriptPath() {
  return path.resolve(path.dirname(fileURLToPath(import.meta.url)), 'subagent-watch.mjs');
}

function defaultReconcilerScriptPath() {
  return path.resolve(path.dirname(fileURLToPath(import.meta.url)), 'subagent-reconciler.mjs');
}

function defaultSpawnReconciler({ reconcilerScriptPath, rootDir, signalsDir, pollIntervalMs, idleGraceMs }) {
  const child = spawn(
    process.execPath,
    [
      reconcilerScriptPath,
      '--root',
      rootDir,
      '--signals-dir',
      signalsDir,
      '--poll-ms',
      String(pollIntervalMs),
      '--idle-grace-ms',
      String(idleGraceMs),
    ],
    {
      detached: true,
      windowsHide: true,
      stdio: 'ignore',
    },
  );
  child.unref();
  return { spawned: true, pid: child.pid ?? null };
}

function isHarnessAutoUserText(text) {
  if (typeof text !== 'string') return false;
  const trimmed = text.trim();
  return (
    trimmed.startsWith('<environment_context>') ||
    trimmed.startsWith('# AGENTS.md instructions') ||
    trimmed.startsWith('<permissions instructions>') ||
    trimmed.startsWith('<turn_aborted>')
  );
}

export function buildBoundedExcerpt(text, maxChars = 12000, { reportPath = null } = {}) {
  if (typeof text !== 'string') {
    return { text: null, truncated: false, fullLength: 0, strategy: 'empty' };
  }
  const fullLength = text.length;
  if (fullLength <= maxChars) {
    return { text, truncated: false, fullLength, strategy: 'full' };
  }
  if (maxChars < 220) {
    const marker = `...[truncated ${fullLength - maxChars} chars]`;
    const sliceLen = Math.max(20, maxChars);
    return {
      text: `${text.slice(0, sliceLen)}\n${marker}`,
      truncated: true,
      fullLength,
      strategy: 'head_only',
    };
  }
  const headLen = Math.max(40, Math.floor(maxChars * 0.72));
  const tailLen = Math.max(40, Math.min(Math.floor(maxChars * 0.22), maxChars - headLen - 40));
  const omitted = text.slice(headLen, fullLength - tailLen);
  const omittedChars = omitted.length;
  const omittedLines = omitted.split(/\r?\n/).length;
  const ref = reportPath ? reportPath : 'fullReportPath';
  const separator = `\n\n...[omitted ${omittedChars} chars / ${omittedLines} lines; see ${ref}]...\n\n`;
  return {
    text: `${text.slice(0, headLen)}${separator}${text.slice(fullLength - tailLen)}`,
    truncated: true,
    fullLength,
    strategy: 'head_tail',
  };
}

export function extractFormalReplyFromReportMarkdown(markdownText) {
  if (typeof markdownText !== 'string' || !markdownText) return null;
  const startToken = `${FORMAL_REPLY_START_MARKER}\n`;
  const startIdx = markdownText.indexOf(startToken);
  if (startIdx >= 0) {
    const contentStart = startIdx + startToken.length;
    const endToken = `\n${FORMAL_REPLY_END_MARKER}`;
    const endIdx = markdownText.indexOf(endToken, contentStart);
    if (endIdx >= contentStart) {
      return markdownText.slice(contentStart, endIdx);
    }
  }
  // Fallback for v1.16.x reports
  const legacyHeader = '## 1. Final Assistant Message\n\n';
  const legacyStart = markdownText.indexOf(legacyHeader);
  if (legacyStart >= 0) {
    const bodyStart = legacyStart + legacyHeader.length;
    const nextSection = markdownText.indexOf('\n## ', bodyStart);
    const extracted = nextSection >= 0 ? markdownText.slice(bodyStart, nextSection) : markdownText.slice(bodyStart);
    return extracted.replace(/\n+$/, '');
  }
  return null;
}

function extractReportSection(markdownText, section, attempt) {
  if (section === 'all') return markdownText;
  if (section === 'formal_reply') {
    const extracted = extractFormalReplyFromReportMarkdown(markdownText);
    return extracted ?? attempt?.formalReply ?? attempt?.candidateReply ?? '';
  }
  if (section === 'summary') {
    const h1 = '## 1. Executive Summary\n\n';
    const idx = markdownText.indexOf(h1);
    if (idx >= 0) {
      const start = idx + h1.length;
      const end = markdownText.indexOf('\n## ', start);
      return (end >= 0 ? markdownText.slice(start, end) : markdownText.slice(start)).trim();
    }
    return buildBoundedExcerpt(attempt?.formalReply ?? attempt?.candidateReply ?? '', 1500, {
      reportPath: attempt?.reportPath,
    }).text ?? '';
  }
  if (section === 'human_delta') {
    const h4 = '## 4. Human Co-Driving & Attachments\n\n';
    const idx = markdownText.indexOf(h4);
    if (idx >= 0) {
      return markdownText.slice(idx + h4.length).trim();
    }
    return JSON.stringify(
      {
        humanContextDelta: attempt?.humanContextDelta ?? [],
        newerHumanTurns: attempt?.newerHumanTurns ?? [],
      },
      null,
      2,
    );
  }
  return markdownText;
}

function formatBudget(task) {
  if (!task) return null;
  const maxStageRounds = task.maxStageRounds ?? 3;
  const stageRound = task.stageRound ?? 0;
  const maxTotalRounds = task.maxTotalRounds ?? 12;
  const round = task.round ?? 0;
  return {
    stage: task.stage,
    stageTitle: task.stageTitle ?? null,
    stageRound,
    maxStageRounds,
    stageRoundsRemaining: Math.max(0, maxStageRounds - stageRound),
    round,
    maxTotalRounds,
    totalRoundsRemaining: Math.max(0, maxTotalRounds - round),
    pauseAfterStage: Boolean(task.pauseAfterStage),
    stageAdvanceApproved: Boolean(task.stageAdvanceApproved),
  };
}

function deriveAbortSource(attempt) {
  if (!attempt || attempt.state !== 'aborted') return null;
  if (attempt.error === 'codex-turn-interrupted-by-hook') return 'Interrupt_hook';
  if (typeof attempt.error === 'string' && attempt.error.startsWith('codex-turn-aborted:')) {
    return 'rollout_turn_aborted';
  }
  return 'unknown';
}

function computeReportMeta(attempt, rawReply, excerptRes) {
  const fullLength = typeof rawReply === 'string' ? rawReply.length : 0;
  const lineCount = typeof rawReply === 'string' && rawReply.length > 0 ? rawReply.split(/\r?\n/).length : 0;
  let reportBytes = null;
  if (attempt?.reportPath && fs.existsSync(attempt.reportPath)) {
    try {
      reportBytes = fs.statSync(attempt.reportPath).size;
    } catch {
      reportBytes = null;
    }
  }
  return {
    fullLength,
    lineCount,
    reportBytes,
    truncated: Boolean(excerptRes?.truncated),
    strategy: excerptRes?.strategy ?? 'empty',
    fullReportPath: attempt?.reportPath ?? null,
  };
}

function buildReportMarkdown({ task, attempt, worker }) {
  const rawReply = attempt.formalReply ?? attempt.candidateReply ?? '(empty)';
  const summaryExcerpt = buildBoundedExcerpt(rawReply, 1500, { reportPath: attempt.reportPath });
  const lineCount = typeof rawReply === 'string' && rawReply.length > 0 ? rawReply.split(/\r?\n/).length : 0;
  const conflictLevel = attempt.workspaceConflict?.level ?? 'none';

  const lines = [
    `# Subagent Attempt Report`,
    '',
    `- **Task**: ${task?.title ?? task?.taskId ?? attempt.taskId}`,
    `- **Task ID**: \`${attempt.taskId}\``,
    `- **Attempt ID**: \`${attempt.attemptId}\``,
    `- **Worker (Codex Thread)**: \`${attempt.workerId}\`${worker?.name ? ` (${worker.name})` : ''}`,
    `- **Access Mode**: \`${attempt.accessMode ?? task?.accessMode ?? 'write'}\``,
    `- **Owner Session**: \`${attempt.ownerSession ?? task?.ownerSession ?? 'unclaimed'}\``,
    `- **Stage / Round**: Stage ${attempt.stage} (${attempt.stageRound}/${task?.maxStageRounds ?? '?'}) · Total ${attempt.round}/${task?.maxTotalRounds ?? '?'} · Kind \`${attempt.roundKind}\``,
    `- **Bound Turn ID**: \`${attempt.matchedTurnId ?? 'unbound'}\``,
    `- **State**: \`${attempt.state}\``,
    `- **Approval Requests Observed**: ${attempt.approvalRequestCount}`,
    `- **Human Participated**: ${attempt.humanParticipated ? 'yes' : 'no'}`,
    `- **Newer Human Turns**: ${attempt.newerHumanTurns?.length ?? 0}`,
    `- **Workspace Conflict**: \`${conflictLevel}\``,
    `- **Reply Metrics**: ${rawReply.length} chars / ${lineCount} lines`,
    `- **Warning**: ${attempt.warning ?? 'none'}`,
    '',
    '## 1. Executive Summary',
    '',
    summaryExcerpt.text ?? '(empty)',
    '',
    '## 2. Full Final Assistant Message',
    '',
    FORMAL_REPLY_START_MARKER,
    rawReply,
    FORMAL_REPLY_END_MARKER,
    '',
    '## 3. Verification & Evidence Index',
    '',
    `- **Workspace**: \`${task?.workspacePath ?? 'unspecified'}\``,
    `- **Access Mode**: \`${attempt.accessMode ?? task?.accessMode ?? 'write'}\``,
    `- **Handoff Prompt File**: ${attempt.handoffPath ? `\`${attempt.handoffPath}\`` : 'inline'}`,
    `- **Workspace Conflict Detail**: ${attempt.workspaceConflict?.detail ?? 'none'}`,
    `- **Diagnostics / Warning**: ${attempt.warning ?? 'none'}`,
    `- **Error / Abort**: ${attempt.error ?? 'none'}`,
    '',
  ];

  lines.push('## 4. Human Co-Driving & Attachments', '');
  if (attempt.humanContextDelta?.length > 0) {
    lines.push('### Mid-Turn Steering / Context Delta', '');
    for (const d of attempt.humanContextDelta) {
      lines.push(`- [${d.receivedAt ?? d.source ?? 'steering'}] (${d.turnId ?? attempt.matchedTurnId ?? '?'}): ${d.text}`);
    }
    lines.push('');
  } else {
    lines.push('- Mid-Turn Steering: none', '');
  }

  if (attempt.newerHumanTurns?.length > 0) {
    lines.push('### Newer Turns After Bound Attempt', '');
    for (const nt of attempt.newerHumanTurns) {
      const tid = nt.turnId ?? nt.id ?? '?';
      const uText = nt.userExcerpt ?? nt.userText ?? '';
      const aText = nt.assistantExcerpt ?? nt.assistantText ?? '';
      lines.push(`- Turn \`${tid}\` (\`${nt.status ?? 'unknown'}\`):`);
      if (uText) lines.push(`  - User: ${uText.slice(0, 500)}`);
      if (aText) lines.push(`  - Assistant: ${aText.slice(0, 500)}`);
    }
    lines.push('');
  } else {
    lines.push('- Newer Human Turns: none', '');
  }

  return lines.join('\n');
}

function resolveBudgets({ maxStageRounds, maxTotalRounds }, config, existingTask = null) {
  const effStage =
    maxStageRounds !== undefined && maxStageRounds !== null
      ? maxStageRounds
      : (existingTask?.maxStageRounds ?? config.defaultMaxStageRounds);
  const effTotal =
    maxTotalRounds !== undefined && maxTotalRounds !== null
      ? maxTotalRounds
      : (existingTask?.maxTotalRounds ?? config.defaultMaxTotalRounds);

  if (!Number.isInteger(effStage) || effStage < 1) throw makeError('invalid-max-stage-rounds');
  if (!Number.isInteger(effTotal) || effTotal < 1) throw makeError('invalid-max-total-rounds');
  if (effStage > effTotal) throw makeError('max-stage-rounds-exceeds-total');
  if (config.maxAllowedRoundsCap > 0 && effTotal > config.maxAllowedRoundsCap) {
    throw makeError('max-rounds-exceeds-cap', {
      requested: effTotal,
      cap: config.maxAllowedRoundsCap,
    });
  }
  return { maxStageRounds: effStage, maxTotalRounds: effTotal };
}

/**
 * Create the standalone Codex Subagent Engine (Worker / Task / Attempt lifecycle,
 * SQLite WAL authoritative state, Hook event ingestion, and On-Demand Reconciler coordination).
 */
export function createSubagentEngine({
  rootDir = defaultSubagentRoot(),
  signalsDir = GLOBAL_SUBAGENT_SIGNALS_ROOT,
  watchScriptPath = defaultWatchScriptPath(),
  reconcilerScriptPath = defaultReconcilerScriptPath(),
  codexHome,
  adapter = createCodexAdapter({ codexHome }),
  store = createSubagentStore({ rootDir }),
  compareRoots = compareProjectRoots,
  spawnReconciler = defaultSpawnReconciler,
  now = () => Date.now(),
  autoSpawnReconciler = true,
  turnPageSize = 10,
  maxTurnPages = 20,
} = {}) {
  const resolvedSignalsDir = path.resolve(signalsDir);
  fs.mkdirSync(resolvedSignalsDir, { recursive: true });
  const queuedAlertTracker = new Map();
  const approvalSignalCache = new Map();

  function signalFilePath(attemptId) {
    if (typeof attemptId !== 'string' || !/^[a-f0-9-]{36}$/i.test(attemptId)) {
      throw makeError('invalid-attempt-id', { attemptId });
    }
    return path.join(resolvedSignalsDir, `${attemptId}.json`);
  }

  function buildWatchCommand(sigPath, afterSeq = 0) {
    return `node "${watchScriptPath}" --signal "${sigPath}" --after-seq ${afterSeq}`;
  }

  function isActionableStatus(state) {
    return ['result_available', 'aborted', 'failed', 'needs_reconciliation', 'submission_unknown', 'cancelled'].includes(
      state,
    );
  }

  function formatAttemptSignal(attempt, task, worker, { overrideStatus = null, extra = {} } = {}) {
    const config = store.loadConfig();
    const maxExcerpt = config.maxReportExcerptChars ?? 12000;
    const rawReply = attempt.formalReply ?? attempt.candidateReply ?? null;
    const excerptRes = buildBoundedExcerpt(rawReply, maxExcerpt, { reportPath: attempt.reportPath });
    const status = overrideStatus ?? attempt.state;
    const terminal = ['result_available', 'accepted', 'rework_requested', 'aborted', 'failed', 'needs_reconciliation', 'cancelled'].includes(
      attempt.state,
    );
    const sigPath = signalFilePath(attempt.attemptId);

    return {
      seq: attempt.signalSeq,
      attemptId: attempt.attemptId,
      taskId: attempt.taskId,
      workerId: attempt.workerId,
      workerName: worker?.name ?? null,
      round: attempt.round,
      stage: attempt.stage,
      stageRound: attempt.stageRound,
      roundKind: attempt.roundKind,
      accessMode: attempt.accessMode ?? task?.accessMode ?? 'write',
      ownerSession: attempt.ownerSession ?? task?.ownerSession ?? null,
      matchedTurnId: attempt.matchedTurnId ?? null,
      queueId: attempt.queueId ?? null,
      status,
      attemptState: attempt.state,
      terminal,
      approvalRequestCount: attempt.approvalRequestCount,
      humanParticipated: attempt.humanParticipated,
      humanContextDelta: attempt.humanContextDelta,
      newerHumanTurns: attempt.newerHumanTurns,
      replyExcerpt: excerptRes.text,
      truncated: excerptRes.truncated,
      fullReportPath: attempt.reportPath ?? null,
      reportMeta: computeReportMeta(attempt, rawReply, excerptRes),
      workspaceConflict: attempt.workspaceConflict ?? null,
      abortSource: deriveAbortSource(attempt),
      warning: attempt.warning ?? null,
      error: attempt.error ?? null,
      openDesktopUri: `codex://threads/${attempt.workerId}`,
      watchCommand: !terminal ? buildWatchCommand(sigPath, attempt.signalSeq) : null,
      signalPath: sigPath,
      updatedAt: new Date(now()).toISOString(),
      ...extra,
    };
  }

  function syncAttemptArtifacts(attemptId, { overrideStatus = null, extra = {} } = {}) {
    const attempt = store.getAttempt(attemptId);
    if (!attempt) return null;
    const task = store.getTask(attempt.taskId);
    const worker = store.getWorker(attempt.workerId);
    const sigPath = signalFilePath(attemptId);

    let reportPath = attempt.reportPath;
    let reportWritten = attempt.reportWritten;

    if (
      attempt.state === 'result_available' &&
      (!reportWritten || !reportPath || !fs.existsSync(reportPath))
    ) {
      reportPath = reportPath ?? path.join(store.reportsDir, `${attemptId}.md`);
      const md = buildReportMarkdown({ task, attempt: { ...attempt, reportPath }, worker });
      atomicText(reportPath, md + '\n');
      reportWritten = true;
      store.markArtifactsSynced(attemptId, { reportWritten: true, reportPath });
    }

    const refreshed = store.getAttempt(attemptId);
    if (refreshed.signalSyncedSeq < refreshed.signalSeq || !fs.existsSync(sigPath)) {
      const payload = formatAttemptSignal(refreshed, task, worker, { overrideStatus, extra });
      atomic(sigPath, payload);
      store.markArtifactsSynced(attemptId, { signalSyncedSeq: refreshed.signalSeq });
      return payload;
    }

    return JSON.parse(fs.readFileSync(sigPath, 'utf8'));
  }

  function writeHeartbeat(leaseCtx = null) {
    try {
      atomic(path.join(resolvedSignalsDir, HEARTBEAT_FILENAME), {
        updatedAt: new Date(now()).toISOString(),
        pid: process.pid,
        holderId: leaseCtx?.holderId ?? null,
        leaseEpoch: leaseCtx?.leaseEpoch ?? null,
      });
    } catch {
      // Best-effort heartbeat write.
    }
  }

  function ensureReconcilerRunning() {
    if (!autoSpawnReconciler) return { spawned: false, reason: 'auto-spawn-disabled' };
    if (store.listInFlightAttempts().length === 0) return { spawned: false, reason: 'no-inflight' };
    const lease = store.getLease();
    if (lease.active) return { spawned: false, reason: 'lease-active', holderPid: lease.holderPid };
    const config = store.loadConfig();
    const res = spawnReconciler({
      reconcilerScriptPath,
      rootDir: store.rootDir,
      signalsDir: resolvedSignalsDir,
      pollIntervalMs: config.pollIntervalMs,
      idleGraceMs: config.reconcilerIdleGraceMs,
    });
    if (res?.spawned) {
      writeHeartbeat({ holderId: 'spawning', leaseEpoch: null });
    }
    return res;
  }

  const HOOK_CAUSAL_ORDER = {
    UserPromptSubmit: 1,
    PermissionRequest: 2,
    Stop: 3,
    Interrupt: 4,
  };

  function parseEventTimestamp(fileName, record) {
    const match = /^(\d+)-/.exec(fileName);
    if (match) {
      const parsed = Number(match[1]);
      if (Number.isFinite(parsed)) return parsed;
    }
    const receivedMs = Date.parse(record?.receivedAt ?? '');
    return Number.isFinite(receivedMs) ? receivedMs : 0;
  }

  function readUnconsumedEvents(workerId) {
    const workerDir = path.join(store.eventsDir, workerId.toLowerCase());
    if (!fs.existsSync(workerDir)) return [];
    const files = fs
      .readdirSync(workerDir)
      .filter((name) => name.endsWith('.json'))
      .sort();
    const parsedItems = [];
    for (const fileName of files) {
      const key = `${workerId.toLowerCase()}/${fileName}`;
      if (store.isEventConsumed(key)) continue;
      const fullPath = path.join(workerDir, fileName);
      try {
        const parsed = JSON.parse(fs.readFileSync(fullPath, 'utf8'));
        const evName = parsed?.cliEvent ?? parsed?.payload?.hook_event_name ?? 'unknown';
        parsedItems.push({
          key,
          fullPath,
          fileName,
          ts: parseEventTimestamp(fileName, parsed),
          priority: HOOK_CAUSAL_ORDER[evName] ?? 5,
          record: parsed,
        });
      } catch {
        // Ignore transient unreadable file; next tick will retry or mark corrupt if persistent.
      }
    }
    parsedItems.sort((a, b) => {
      if (a.ts !== b.ts) return a.ts - b.ts;
      if (a.priority !== b.priority) return a.priority - b.priority;
      return a.fileName.localeCompare(b.fileName);
    });
    return parsedItems.map(({ key, fullPath, record }) => ({ key, fullPath, record }));
  }

  function ingestHookEventsForWorker(workerId, activeAttempt, leaseCtx = null) {
    const events = readUnconsumedEvents(workerId);
    let approvalAlert = null;

    for (const item of events) {
      const rec = item.record;
      const evName = rec?.cliEvent ?? rec?.payload?.hook_event_name ?? 'unknown';
      const payload = rec?.payload ?? {};
      const turnId = typeof payload.turn_id === 'string' ? payload.turn_id : null;
      const receivedAt = rec?.receivedAt ?? new Date(now()).toISOString();

      store.runFenced(leaseCtx, () => {
        if (store.isEventConsumed(item.key)) return;
        const fresh = activeAttempt ? store.getAttempt(activeAttempt.attemptId) : null;
        let deferConsume = false;

        if (fresh && IN_FLIGHT_ATTEMPT_STATES.includes(fresh.state)) {
          if (evName === 'UserPromptSubmit') {
            const headerAttemptId = extractAttemptIdFromPrompt(payload.prompt);
            if (headerAttemptId === fresh.attemptId && turnId) {
              const nextState = ['submitting', 'queued', 'submission_unknown'].includes(fresh.state)
                ? 'running'
                : fresh.state;
              store.updateAttempt(fresh.attemptId, {
                matchedTurnId: fresh.matchedTurnId ?? turnId,
                state: nextState,
              });
            } else if (turnId && fresh.matchedTurnId && turnId === fresh.matchedTurnId) {
              const delta = [...fresh.humanContextDelta, {
                kind: 'same_turn_steering',
                source: 'UserPromptSubmit',
                turnId,
                text: String(payload.prompt ?? '').trim(),
                receivedAt,
              }];
              store.updateAttempt(fresh.attemptId, {
                humanParticipated: true,
                humanContextDelta: delta,
              });
            } else if (typeof payload.prompt === 'string' && payload.prompt.trim()) {
              // Post-turn or separate human prompt while attempt was in-flight/bound
              const delta = [...fresh.humanContextDelta, {
                kind: 'human_prompt_observed',
                source: 'UserPromptSubmit',
                turnId,
                text: payload.prompt.trim(),
                receivedAt,
              }];
              store.updateAttempt(fresh.attemptId, {
                humanContextDelta: delta,
              });
            }
          } else if (evName === 'PermissionRequest') {
            if (!turnId || !fresh.matchedTurnId || turnId === fresh.matchedTurnId) {
              const nextCount = fresh.approvalRequestCount + 1;
              store.updateAttempt(
                fresh.attemptId,
                { approvalRequestCount: nextCount },
                { bumpSignal: true },
              );
              approvalAlert = {
                toolName: payload.tool_name ?? null,
                command: payload.tool_input?.command ?? null,
                description: payload.tool_input?.description ?? null,
                receivedAt,
              };
              approvalSignalCache.set(fresh.attemptId, approvalAlert);
            }
          } else if (evName === 'Stop') {
            if (turnId && fresh.matchedTurnId === turnId) {
              const candidateReply =
                typeof payload.last_assistant_message === 'string'
                  ? payload.last_assistant_message
                  : fresh.candidateReply;
              const nextState = ['submitting', 'queued', 'running', 'submission_unknown'].includes(fresh.state)
                ? 'candidate_reported'
                : fresh.state;
              store.updateAttempt(fresh.attemptId, {
                candidateReply,
                candidateStopCount: fresh.candidateStopCount + 1,
                state: nextState,
              });
            } else if (turnId && !fresh.matchedTurnId) {
              const evMs = Date.parse(receivedAt);
              const attMs = Date.parse(fresh.createdAt);
              if (!Number.isFinite(evMs) || !Number.isFinite(attMs) || evMs >= attMs - 5000) {
                deferConsume = true;
              }
            }
          } else if (evName === 'Interrupt') {
            if (turnId && fresh.matchedTurnId === turnId) {
              store.updateAttempt(
                fresh.attemptId,
                {
                  state: 'aborted',
                  error: 'codex-turn-interrupted-by-hook',
                },
                { bumpSignal: true },
              );
              store.updateTask(fresh.taskId, {
                status: 'paused_guard',
                pauseReason: 'codex-turn-aborted',
              });
            } else if (turnId && !fresh.matchedTurnId) {
              const evMs = Date.parse(receivedAt);
              const attMs = Date.parse(fresh.createdAt);
              if (!Number.isFinite(evMs) || !Number.isFinite(attMs) || evMs >= attMs - 5000) {
                deferConsume = true;
              }
            }
          }
        }

        if (!deferConsume) {
          store.markEventConsumed({
            eventFile: item.key,
            workerId,
            eventType: evName,
            turnId,
            receivedAt,
          });
        }
      });
    }

    return approvalAlert;
  }

  async function scanTurnsForAttempt(workerId, attemptId, afterTurnId) {
    let cursor = null;
    const scannedTurns = [];
    const matchedTurns = [];
    const seenCursors = new Set();

    for (let page = 0; page < maxTurnPages; page += 1) {
      const res = await adapter.listTurnsPage(workerId, {
        cursor,
        limit: turnPageSize,
        itemsView: 'summary',
      });
      const turns = Array.isArray(res?.data) ? res.data : [];
      let reachedBoundary = false;

      for (const turn of turns) {
        scannedTurns.push(turn);
        if (extractAttemptIdFromPrompt(turn.userText) === attemptId) {
          matchedTurns.push(turn);
        }
        if (afterTurnId && turn.id === afterTurnId) {
          reachedBoundary = true;
          break;
        }
      }

      if (reachedBoundary || !res?.nextCursor || seenCursors.has(res.nextCursor)) {
        break;
      }
      seenCursors.add(res.nextCursor);
      cursor = res.nextCursor;
    }

    return { scannedTurns, matchedTurns };
  }

  async function detectExtraSteeringUsers(workerId, matchedTurn, existingAttempt) {
    if (existingAttempt.humanContextDelta?.some((d) => d.kind === 'same_turn_steering' && d.turnId === matchedTurn.id)) {
      return {
        humanParticipated: existingAttempt.humanParticipated,
        humanContextDelta: existingAttempt.humanContextDelta,
      };
    }

    let userMessages = matchedTurn.userMessages ?? [];
    if (userMessages.length <= 1 && typeof adapter.readTurnFullUsers === 'function') {
      try {
        const fullUsers = await adapter.readTurnFullUsers(workerId, matchedTurn.id);
        if (Array.isArray(fullUsers) && fullUsers.length > userMessages.length) {
          userMessages = fullUsers;
        }
      } catch {
        // Best-effort steering recovery if full turn lookup fails.
      }
    }

    const extras = userMessages.filter(
      (m) => extractAttemptIdFromPrompt(m.text) !== existingAttempt.attemptId && !isHarnessAutoUserText(m.text),
    );
    if (extras.length === 0) {
      return {
        humanParticipated: existingAttempt.humanParticipated,
        humanContextDelta: existingAttempt.humanContextDelta,
      };
    }

    const delta = [...(existingAttempt.humanContextDelta ?? [])];
    for (const ex of extras) {
      if (!delta.some((d) => d.kind === 'same_turn_steering' && d.text === ex.text)) {
        delta.push({
          kind: 'same_turn_steering',
          source: 'structured_history',
          turnId: matchedTurn.id,
          text: ex.text,
        });
      }
    }
    return { humanParticipated: true, humanContextDelta: delta };
  }

  async function reconcileAttempt(attemptId, { leaseCtx = null } = {}) {
    let attempt = store.getAttempt(attemptId);
    if (!attempt) throw makeError('attempt-not-found', { attemptId });
    const worker = store.getWorker(attempt.workerId);
    const config = store.loadConfig();

    const approvalAlert = ingestHookEventsForWorker(attempt.workerId, attempt, leaseCtx);
    attempt = store.getAttempt(attemptId);

    if (!IN_FLIGHT_ATTEMPT_STATES.includes(attempt.state)) {
      const sig = syncAttemptArtifacts(attemptId);
      return { attempt: store.getAttempt(attemptId), signal: sig };
    }

    // If approval arrived and attempt is still non-terminal, emit waiting_approval immediately.
    if (approvalAlert) {
      const sig = syncAttemptArtifacts(attemptId, {
        overrideStatus: 'waiting_approval',
        extra: { approvalRequest: approvalAlert },
      });
      return { attempt, signal: sig };
    }

    // Structured history scan (Authoritative source for turn completion & attribution)
    let scan;
    try {
      scan = await scanTurnsForAttempt(attempt.workerId, attempt.attemptId, attempt.afterTurnId);
    } catch {
      const sig = syncAttemptArtifacts(attemptId);
      return { attempt, signal: sig };
    }

    if (scan.matchedTurns.length > 1) {
      store.runFenced(leaseCtx, () => {
        store.updateAttempt(
          attemptId,
          {
            state: 'needs_reconciliation',
            warning: 'ambiguous-attempt-header-matches',
          },
          { bumpSignal: true },
        );
        store.updateTask(attempt.taskId, {
          status: 'paused_guard',
          pauseReason: 'ambiguous-attempt-header-matches',
        });
      });
      const sig = syncAttemptArtifacts(attemptId);
      return { attempt: store.getAttempt(attemptId), signal: sig };
    }

    if (scan.matchedTurns.length === 0) {
      let queueMatched = false;
      let recoveredQueueId = attempt.queueId;
      try {
        const qRes = await adapter.listQueue(attempt.workerId);
        const items = Array.isArray(qRes?.data) ? qRes.data : [];
        const hit = items.find(
          (q) =>
            (attempt.queueId && q?.id === attempt.queueId) ||
            (typeof q?.message === 'string' && q.message.includes(attempt.attemptId)) ||
            (typeof q?.text === 'string' && q.text.includes(attempt.attemptId)),
        );
        if (hit) {
          queueMatched = true;
          recoveredQueueId = recoveredQueueId ?? hit.id ?? null;
        }
      } catch {
        // Queue listing unavailable transiently.
      }

      if (queueMatched && ['submitting', 'submission_unknown'].includes(attempt.state)) {
        store.runFenced(leaseCtx, () => {
          store.updateAttempt(
            attemptId,
            {
              queueId: recoveredQueueId,
              state: 'queued',
              error: null,
            },
            { bumpSignal: true },
          );
        });
        attempt = store.getAttempt(attemptId);
      }

      const elapsedMs = now() - Date.parse(attempt.createdAt);
      const alertThresholdMs = (config.queuedAlertSeconds ?? 45) * 1000;
      if (
        ['queued', 'submitting'].includes(attempt.state) &&
        elapsedMs >= alertThresholdMs &&
        !queuedAlertTracker.has(attemptId)
      ) {
        queuedAlertTracker.set(attemptId, now());
        store.runFenced(leaseCtx, () => {
          store.updateAttempt(attemptId, {}, { bumpSignal: true });
        });
        const sig = syncAttemptArtifacts(attemptId, {
          overrideStatus: 'queued_waiting',
          extra: {
            queuedSeconds: Math.floor(elapsedMs / 1000),
            detail: '任务仍在 Codex 原生队列等待开始；若桌面尚未打开该线程请点击 openDesktopUri，若上一轮曾手动停止导致队列暂停请点击桌面输入框上方的「继续」按钮。',
          },
        });
        return { attempt: store.getAttempt(attemptId), signal: sig };
      }

      const sig = syncAttemptArtifacts(attemptId);
      return { attempt: store.getAttempt(attemptId), signal: sig };
    }

    // Exact unique turn match (count === 1)
    const matchedTurn = scan.matchedTurns[0];
    if (!attempt.matchedTurnId && matchedTurn.id) {
      store.runFenced(leaseCtx, () => {
        store.updateAttempt(attemptId, { matchedTurnId: matchedTurn.id });
      });
      ingestHookEventsForWorker(attempt.workerId, store.getAttempt(attemptId), leaseCtx);
      attempt = store.getAttempt(attemptId);
      if (!IN_FLIGHT_ATTEMPT_STATES.includes(attempt.state)) {
        const sig = syncAttemptArtifacts(attemptId);
        return { attempt, signal: sig };
      }
    }

    const matchIdx = scan.scannedTurns.findIndex((t) => t.id === matchedTurn.id);
    const newerHumanTurns = (matchIdx > 0 ? scan.scannedTurns.slice(0, matchIdx) : []).map((t) => ({
      turnId: t.id,
      status: t.status,
      userExcerpt: t.userText.slice(0, 400),
      assistantExcerpt: t.assistantText.slice(0, 400),
    }));

    if (matchedTurn.status === 'completed') {
      const formalReply = matchedTurn.assistantText ?? '';
      const steering = await detectExtraSteeringUsers(attempt.workerId, matchedTurn, attempt);
      const warnings = [];
      if (attempt.candidateReply !== null && attempt.candidateReply !== formalReply) {
        warnings.push('candidate-formal-mismatch');
      } else if (attempt.candidateStopCount === 0) {
        warnings.push('stop-hook-not-observed-recovered-via-history');
      }
      if (!formalReply.trim()) {
        warnings.push('formal-reply-empty');
      }
      const warningStr = warnings.length ? warnings.join(';') : null;
      const reportPath = path.join(store.reportsDir, `${attemptId}.md`);
      const task = store.getTask(attempt.taskId);

      store.runFenced(leaseCtx, () => {
        store.updateAttempt(
          attemptId,
          {
            matchedTurnId: matchedTurn.id,
            state: 'result_available',
            formalReply,
            newerHumanTurns,
            humanParticipated: steering.humanParticipated,
            humanContextDelta: steering.humanContextDelta,
            reportPath,
            reportWritten: false,
            warning: warningStr,
            error: null,
          },
          { bumpSignal: true },
        );
        store.updateTask(attempt.taskId, {
          status: 'awaiting_verification',
          pauseReason:
            task?.humanPolicy === 'pause_on_human' && steering.humanParticipated
              ? 'human_participated'
              : newerHumanTurns.length > 0
                ? 'newer_human_turns_present'
                : null,
        });
      });

      const sig = syncAttemptArtifacts(attemptId);
      return { attempt: store.getAttempt(attemptId), signal: sig };
    }

    if (matchedTurn.status === 'failed') {
      store.runFenced(leaseCtx, () => {
        store.updateAttempt(
          attemptId,
          {
            matchedTurnId: matchedTurn.id,
            state: 'failed',
            newerHumanTurns,
            error: 'codex-turn-failed',
          },
          { bumpSignal: true },
        );
        store.updateTask(attempt.taskId, {
          status: 'paused_guard',
          pauseReason: 'codex-turn-failed',
        });
      });
      const sig = syncAttemptArtifacts(attemptId);
      return { attempt: store.getAttempt(attemptId), signal: sig };
    }

    if (matchedTurn.status === 'interrupted') {
      // Phase 0 Constraint #2 (A9): Independent app-server displays in-progress turns as 'interrupted'.
      // Only transition to 'aborted' when Interrupt hook or rollout turn_aborted confirms an actual abort.
      let rolloutAbort = { checked: false, aborted: false, reason: null };
      if (worker?.rolloutPath && typeof adapter.checkRolloutAborted === 'function') {
        try {
          rolloutAbort = adapter.checkRolloutAborted(worker.rolloutPath, matchedTurn.id);
        } catch {
          rolloutAbort = { checked: false, aborted: false, reason: null };
        }
      }
      if (rolloutAbort.aborted) {
        store.runFenced(leaseCtx, () => {
          store.updateAttempt(
            attemptId,
            {
              matchedTurnId: matchedTurn.id,
              state: 'aborted',
              newerHumanTurns,
              error: `codex-turn-aborted:${rolloutAbort.reason ?? 'interrupted'}`,
            },
            { bumpSignal: true },
          );
          store.updateTask(attempt.taskId, {
            status: 'paused_guard',
            pauseReason: 'codex-turn-aborted',
          });
        });
        const sig = syncAttemptArtifacts(attemptId);
        return { attempt: store.getAttempt(attemptId), signal: sig };
      }

      // Otherwise treat as still running and pin matchedTurnId safely.
      store.runFenced(leaseCtx, () => {
        if (attempt.matchedTurnId !== matchedTurn.id || ['submitting', 'queued', 'submission_unknown'].includes(attempt.state)) {
          store.updateAttempt(attemptId, {
            matchedTurnId: matchedTurn.id,
            state: attempt.state === 'candidate_reported' ? 'candidate_reported' : 'running',
            newerHumanTurns,
          });
        }
      });
      const sig = syncAttemptArtifacts(attemptId);
      return { attempt: store.getAttempt(attemptId), signal: sig };
    }

    // Any other active status (e.g. inProgress)
    store.runFenced(leaseCtx, () => {
      if (attempt.matchedTurnId !== matchedTurn.id || ['submitting', 'queued', 'submission_unknown'].includes(attempt.state)) {
        store.updateAttempt(attemptId, {
          matchedTurnId: matchedTurn.id,
          state: 'running',
          newerHumanTurns,
        });
      }
    });
    const sig = syncAttemptArtifacts(attemptId);
    return { attempt: store.getAttempt(attemptId), signal: sig };
  }

  async function reconcileAllInFlight({ leaseCtx = null } = {}) {
    const inFlight = store.listInFlightAttempts();
    const results = [];
    for (const att of inFlight) {
      results.push(await reconcileAttempt(att.attemptId, { leaseCtx }));
    }
    // Also regenerate missing artifacts/signals for recent completed attempts (A6)
    for (const task of store.listTasks(20)) {
      const latest = store.getLatestAttemptForTask(task.taskId);
      if (latest && latest.state === 'result_available') {
        const sigPath = signalFilePath(latest.attemptId);
        if (!latest.reportWritten || !latest.reportPath || !fs.existsSync(latest.reportPath) || !fs.existsSync(sigPath)) {
          syncAttemptArtifacts(latest.attemptId);
        }
      }
    }
    if (leaseCtx) writeHeartbeat(leaseCtx);
    return results;
  }

  function assertTaskOwner(task, callerOwner, { forceTakeover = false } = {}) {
    const caller = normalizeOwnerSession(callerOwner);
    if (task?.ownerSession && task.ownerSession !== caller) {
      if (!forceTakeover) {
        throw makeError('task-owner-mismatch', {
          taskId: task.taskId,
          workerId: task.workerId,
          expectedOwner: task.ownerSession,
          actualOwner: caller,
        });
      }
      return { caller, takenOverFrom: task.ownerSession };
    }
    return { caller, takenOverFrom: null };
  }

  function assertWorkerOwner(worker, callerOwner, { forceTakeover = false } = {}) {
    const caller = normalizeOwnerSession(callerOwner);
    if (!worker) return { caller, takenOverFrom: null };
    if (worker.ownerSession && worker.ownerSession !== caller) {
      if (!forceTakeover) {
        throw makeError('worker-owned-by-other-session', {
          workerId: worker.workerId,
          expectedOwner: worker.ownerSession,
          actualOwner: caller,
        });
      }
      return { caller, takenOverFrom: worker.ownerSession };
    }
    const activeTasks = store.listActiveTasksForWorker(worker.workerId);
    const foreignTask = activeTasks.find((t) => t.ownerSession && t.ownerSession !== caller);
    if (foreignTask) {
      if (!forceTakeover) {
        throw makeError('worker-owned-by-other-session', {
          workerId: worker.workerId,
          activeTaskId: foreignTask.taskId,
          activeTaskStatus: foreignTask.status,
          expectedOwner: foreignTask.ownerSession,
          actualOwner: caller,
        });
      }
      return { caller, takenOverFrom: foreignTask.ownerSession };
    }
    return { caller, takenOverFrom: null };
  }

  function evaluateWorkspaceConflict({ effectiveWorkerId, effectiveWorkspacePath, effectiveAccessMode }) {
    if (!effectiveWorkspacePath) {
      return {
        level: 'none',
        warning: null,
        detail: null,
        peers: [],
      };
    }
    const severityRank = {
      none: 0,
      read_write_advisory: 1,
      same_repo_advisory: 2,
      write_conflict: 3,
    };
    const peers = [];
    for (const other of store.listInFlightAttempts()) {
      if (other.workerId === effectiveWorkerId) continue;
      const otherTask = store.getTask(other.taskId);
      const otherWorker = store.getWorker(other.workerId);
      const otherRoots = otherTask?.workspacePath
        ? [otherTask.workspacePath]
        : (otherWorker?.roots ?? []);
      if (!otherRoots.length) continue;
      const relation = compareRoots(effectiveWorkspacePath, otherRoots);
      if (!WORKSPACE_COMPATIBLE_RELATIONS.has(relation)) continue;
      const otherMode = other.accessMode ?? otherTask?.accessMode ?? 'write';

      let pairLevel = 'none';
      if (effectiveAccessMode === 'write' && otherMode === 'write') {
        pairLevel = relation === 'same-repo' ? 'same_repo_advisory' : 'write_conflict';
      } else if (effectiveAccessMode !== otherMode) {
        pairLevel = relation === 'same-repo' ? 'none' : 'read_write_advisory';
      }

      peers.push({
        workerId: other.workerId,
        workerName: otherWorker?.name ?? null,
        taskId: other.taskId,
        attemptId: other.attemptId,
        accessMode: otherMode,
        relation,
        pairLevel,
        ownerSession: other.ownerSession ?? otherTask?.ownerSession ?? null,
      });
    }

    let highest = 'none';
    for (const p of peers) {
      if ((severityRank[p.pairLevel] ?? 0) > (severityRank[highest] ?? 0)) {
        highest = p.pairLevel;
      }
    }

    if (highest === 'none') {
      return {
        level: 'none',
        warning: null,
        detail:
          peers.length > 0
            ? `并行只读安全：与 ${peers.length} 个在途只读/跨 worktree Worker 共享上下文，无写冲突。`
            : null,
        peers,
      };
    }

    const relevantPeers = peers.filter((p) => p.pairLevel === highest).map((p) => p.workerId);
    let warning;
    let detail;
    if (highest === 'write_conflict') {
      warning = `workspace-write-conflict:${relevantPeers.join(',')}`;
      detail = `高风险写冲突：当前 Worker (${effectiveAccessMode}) 与在途写 Worker [${relevantPeers.join(', ')}] 位于同一 worktree/重叠路径，可能互相覆盖文件。`;
    } else if (highest === 'same_repo_advisory') {
      warning = `workspace-same-repo-write-advisory:${relevantPeers.join(',')}`;
      detail = `同仓不同 worktree 并行写提示：当前 Worker (${effectiveAccessMode}) 与 [${relevantPeers.join(', ')}] 位于同一 Git 仓库的不同 worktree，提交或合并时请注意分支协调。`;
    } else {
      warning = `workspace-read-write-advisory:${relevantPeers.join(',')}`;
      detail = `读写并行提示：当前工作区同时存在 write 与 read_only Worker [${relevantPeers.join(', ')}]，只读审阅可能观察到正在修改的中间文件。`;
    }

    return {
      level: highest,
      warning,
      detail,
      peers,
    };
  }

  async function resolveSessionWithRetry(sessionId, { retries = 3, delayMs = 150 } = {}) {
    for (let i = 0; i <= retries; i += 1) {
      try {
        return await adapter.resolveSession(sessionId);
      } catch {
        if (i < retries) {
          await new Promise((resolve) => setTimeout(resolve, delayMs));
        }
      }
    }
    return null;
  }

  async function inspectEnvironment({ workspacePath, ownerSession = null } = {}) {
    const callerOwner = normalizeOwnerSession(ownerSession);
    const config = store.loadConfig();
    const hookHealth = store.getHookHealth();
    const capabilities = adapter.inspectCapabilities({ hookHealth });
    const workers = store.listWorkers()
      .filter((w) => w.status !== 'detached')
      .map((w) => ({
        ...w,
        workspaceRelation: workspacePath ? compareRoots(workspacePath, w.roots) : null,
        activeAttempt: store.getActiveAttemptForWorker(w.workerId),
        ownedByCaller: callerOwner ? w.ownerSession === callerOwner : null,
      }));
    const activeTasks = store.listTasks(20).map((t) => ({
      ...t,
      ownedByCaller: callerOwner ? t.ownerSession === callerOwner : null,
      budget: formatBudget(t),
    }));
    const inFlightAttempts = store.listInFlightAttempts();
    const lease = store.getLease();

    const activeWorkersConcurrency = inFlightAttempts.map((att) => {
      const t = store.getTask(att.taskId);
      const w = store.getWorker(att.workerId);
      const targetRoots = t?.workspacePath ? [t.workspacePath] : (w?.roots ?? []);
      return {
        workerId: att.workerId,
        workerName: w?.name ?? null,
        taskId: att.taskId,
        attemptId: att.attemptId,
        accessMode: att.accessMode ?? t?.accessMode ?? 'write',
        ownerSession: att.ownerSession ?? t?.ownerSession ?? null,
        workspacePath: t?.workspacePath ?? null,
        workspaceRelation: workspacePath && targetRoots.length ? compareRoots(workspacePath, targetRoots) : null,
      };
    });
    const relevantConcurrency = workspacePath
      ? activeWorkersConcurrency.filter((item) => WORKSPACE_COMPATIBLE_RELATIONS.has(item.workspaceRelation))
      : activeWorkersConcurrency;

    return {
      mode: 'standalone',
      console43187Required: false,
      capabilities,
      config,
      workers,
      activeTasks,
      inFlightAttempts,
      workspaceConcurrency: {
        workspacePath: workspacePath ?? null,
        activeWriteWorkers: relevantConcurrency.filter((c) => c.accessMode === 'write').length,
        activeReadOnlyWorkers: relevantConcurrency.filter((c) => c.accessMode === 'read_only').length,
        activeWorkers: relevantConcurrency,
      },
      reconcilerLease: lease,
    };
  }

  async function manageSession({
    action,
    workerId,
    search = '',
    limit = 30,
    workspacePath,
    projectId,
    modelId,
    prompt,
    lastTurnId,
    name,
    humanPolicy,
    ownerSession = null,
    forceTakeover = false,
    confirmUserApproved = false,
    openInDesktop = true,
  } = {}) {
    const allowed = ['list', 'attach', 'detach', 'open_desktop', 'catalog', 'fork_preview', 'spawn', 'fork'];
    if (!allowed.includes(action)) {
      throw makeError('invalid-session-action', { action });
    }
    const callerOwner = normalizeOwnerSession(ownerSession);

    if (action === 'list') {
      const native = await adapter.listSessions({ search, limit });
      const attached = new Map(store.listWorkers().map((w) => [w.workerId, w]));
      return {
        action,
        sessions: (native.sessions ?? []).map((s) => ({
          ...s,
          attached: attached.has(s.sessionId) && attached.get(s.sessionId).status !== 'detached',
          ownerSession: attached.get(s.sessionId)?.ownerSession ?? null,
          workspaceRelation: workspacePath ? compareRoots(workspacePath, s.roots) : null,
        })),
      };
    }

    if (action === 'attach') {
      if (typeof workerId !== 'string' || !/^[a-f0-9-]{36}$/i.test(workerId)) {
        throw makeError('invalid-worker-id', { workerId });
      }
      const existingWorker = store.getWorker(workerId);
      let takenOverFrom = null;
      if (existingWorker && existingWorker.status !== 'detached') {
        const ownership = assertWorkerOwner(existingWorker, callerOwner, { forceTakeover });
        takenOverFrom = ownership.takenOverFrom;
      }
      const session = await adapter.resolveSession(workerId);
      const policy = humanPolicy ?? store.loadConfig().defaultHumanPolicy;
      const worker = store.upsertWorker({
        workerId: session.sessionId,
        name: name ?? session.title,
        projectId: session.projectId ?? null,
        roots: session.roots ?? [],
        rolloutPath: session.connection?.rolloutPath ?? null,
        ownerSession: callerOwner !== null ? callerOwner : undefined,
        status: 'idle',
        humanPolicy: policy,
      });
      return {
        action,
        worker,
        takenOverFrom,
        workspaceRelation: workspacePath ? compareRoots(workspacePath, worker.roots) : null,
      };
    }

    if (action === 'detach') {
      if (!workerId) throw makeError('invalid-worker-id');
      const existingWorker = store.getWorker(workerId);
      if (existingWorker && existingWorker.status !== 'detached') {
        assertWorkerOwner(existingWorker, callerOwner, { forceTakeover });
      }
      return { action, ...store.detachWorker(workerId) };
    }

    if (action === 'open_desktop') {
      if (!workerId) throw makeError('invalid-worker-id');
      const res = await adapter.openDesktop(workerId);
      return { action, workerId, ...res };
    }

    if (action === 'catalog') {
      const cat = await adapter.getCatalog();
      let matchedProjectId = null;
      if (workspacePath && Array.isArray(cat?.projects)) {
        const priority = { 'same-worktree': 3, 'same-repo': 2, overlap: 1 };
        let best = 0;
        for (const p of cat.projects) {
          const score = priority[compareRoots(workspacePath, p.roots ?? [])] ?? 0;
          if (score > best) {
            best = score;
            matchedProjectId = p.id;
          }
        }
      }
      return { action, matchedProjectId, ...cat };
    }

    if (action === 'fork_preview') {
      if (!workerId) throw makeError('invalid-worker-id');
      const preview = await adapter.forkPreview({ parentId: workerId });
      return { action, workerId, ...preview };
    }

    if (confirmUserApproved !== true) {
      throw makeError('session-mutation-requires-user-confirmation', { action });
    }

    if (action === 'spawn') {
      if (typeof prompt !== 'string' || !prompt.trim()) throw makeError('invalid-first-message');
      if (typeof modelId !== 'string' || !modelId.trim()) throw makeError('codex-model-id-required');
      const cat = await adapter.getCatalog();
      const projects = cat?.projects ?? [];
      let project = projectId ? projects.find((p) => p.id === projectId || p.bindingProjectId === projectId) : null;
      if (!project && workspacePath) {
        const priority = { 'same-worktree': 3, 'same-repo': 2, overlap: 1 };
        let best = 0;
        for (const p of projects) {
          const score = priority[compareRoots(workspacePath, p.roots ?? [])] ?? 0;
          if (score > best) {
            best = score;
            project = p;
          }
        }
      }
      if (!project) throw makeError('codex-project-id-required');

      let identified = null;
      const created = await adapter.createSession({
        project,
        modelId,
        prompt,
        onIdentify: (info) => {
          identified = info;
        },
      });
      if (!created?.sessionId || created.identityMismatch || created.modelMismatch) {
        throw makeError('codex-spawn-unconfirmed', {
          sessionId: created?.sessionId ?? identified?.sessionId ?? null,
          created,
        });
      }
      if (created.firstTurnError === 'model-not-found') {
        throw makeError('codex-model-not-found', {
          sessionId: created.sessionId,
          modelId,
          created,
        });
      }
      const resolved = await resolveSessionWithRetry(created.sessionId);
      const worker = store.upsertWorker({
        workerId: created.sessionId,
        name: name ?? resolved?.title ?? prompt.slice(0, 60),
        projectId: project.id,
        roots: resolved?.roots?.length ? resolved.roots : (project.roots ?? []),
        rolloutPath: resolved?.connection?.rolloutPath ?? null,
        modelId: created.actualModel ?? modelId,
        ownerSession: callerOwner,
        status: 'idle',
        humanPolicy: humanPolicy ?? store.loadConfig().defaultHumanPolicy,
      });
      const firstTurnWarning =
        created.firstTurnStatus && created.firstTurnStatus !== 'completed'
          ? `codex-spawn-first-turn-${created.firstTurnStatus}`
          : null;
      const desktop = openInDesktop ? await adapter.openDesktop(worker.workerId).catch((e) => ({ error: e.message })) : null;
      return {
        action,
        worker,
        creation: {
          ...created,
          firstTurnId: identified?.firstTurnId ?? null,
        },
        firstTurnWarning,
        openDesktop: desktop,
      };
    }

    // action === 'fork'
    if (!workerId) throw makeError('invalid-worker-id');
    const preview = await adapter.forkPreview({ parentId: workerId });
    const targetTurnId = lastTurnId ?? preview?.turns?.[0]?.id ?? null;
    if (!targetTurnId) throw makeError('no-completed-turns-to-fork');
    const parentWorker = store.getWorker(workerId);
    const parentHadInFlightAttempt = Boolean(store.getActiveAttemptForWorker(workerId));
    const forked = await adapter.forkSession({
      parentId: workerId,
      lastTurnId: targetTurnId,
      projectId: preview.projectId,
    });
    if (forked?.receiptMismatch) {
      throw makeError('codex-fork-receipt-mismatch', {
        sessionId: forked.sessionId ?? null,
        fork: forked,
      });
    }
    let forkVerified = null;
    if (typeof adapter.checkFork === 'function') {
      try {
        forkVerified = Boolean(
          await adapter.checkFork({
            sessionId: forked.sessionId,
            parentId: workerId,
            lastTurnId: targetTurnId,
            projectId: preview.projectId,
            expectedModel: forked.actualModel ?? parentWorker?.modelId ?? undefined,
          }),
        );
      } catch {
        forkVerified = false;
      }
    }
    const resolved = await resolveSessionWithRetry(forked.sessionId);
    const worker = store.upsertWorker({
      workerId: forked.sessionId,
      name: name ?? resolved?.title ?? `Fork of ${workerId.slice(0, 8)}`,
      projectId: forked.projectId ?? preview.projectId ?? null,
      roots: resolved?.roots?.length ? resolved.roots : (parentWorker?.roots ?? []),
      rolloutPath: resolved?.connection?.rolloutPath ?? null,
      modelId: forked.actualModel ?? parentWorker?.modelId ?? null,
      parentWorkerId: workerId,
      forkedFromTurnId: targetTurnId,
      ownerSession: callerOwner,
      status: 'idle',
      humanPolicy: humanPolicy ?? parentWorker?.humanPolicy ?? store.loadConfig().defaultHumanPolicy,
    });
    const desktop = openInDesktop ? await adapter.openDesktop(worker.workerId).catch((e) => ({ error: e.message })) : null;
    return {
      action,
      worker,
      fork: {
        ...forked,
        lastTurnId: targetTurnId,
        forkVerified,
      },
      parentHadInFlightAttempt,
      openDesktop: desktop,
    };
  }

  async function sendToWorker({
    workerId,
    taskId,
    instruction,
    title,
    objective,
    acceptanceCriteria,
    workspacePath,
    accessMode,
    allowWriteConflict = false,
    roundKind,
    stageTitle,
    stageCompletionNote,
    maxStageRounds,
    maxTotalRounds,
    pauseAfterStage,
    approveStageAdvance = false,
    humanPolicy,
    skipWorkspaceCheck = false,
    acknowledgeHumanContext = false,
    ownerSession = null,
    forceTakeover = false,
  } = {}) {
    if (typeof instruction !== 'string' || !instruction.trim()) {
      throw makeError('invalid-instruction');
    }
    const config = store.loadConfig();
    const callerOwner = normalizeOwnerSession(ownerSession);

    let effectiveWorkerId = workerId ?? null;
    let existingTask = null;
    if (taskId) {
      existingTask = store.getTask(taskId);
      if (!existingTask) throw makeError('task-not-found', { taskId });
      if (effectiveWorkerId && effectiveWorkerId !== existingTask.workerId) {
        throw makeError('task-worker-mismatch', { taskId, expected: existingTask.workerId, actual: effectiveWorkerId });
      }
      effectiveWorkerId = existingTask.workerId;
    }
    if (!effectiveWorkerId) throw makeError('worker-id-required');

    const worker = store.getWorker(effectiveWorkerId);
    if (!worker || worker.status === 'detached') {
      throw makeError('worker-not-attached', { workerId: effectiveWorkerId });
    }

    // Check active attempt first (never resend when in-flight / submission_unknown)
    const activeAttempt = store.getActiveAttemptForWorker(effectiveWorkerId);
    if (activeAttempt) {
      if (activeAttempt.state === 'submission_unknown' || activeAttempt.state === 'submitting') {
        throw makeError('pending-submission-needs-reconciliation', {
          workerId: effectiveWorkerId,
          taskId: activeAttempt.taskId,
          attemptId: activeAttempt.attemptId,
          state: activeAttempt.state,
          ownerSession: activeAttempt.ownerSession ?? null,
        });
      }
      throw makeError('worker-already-has-inflight-attempt', {
        workerId: effectiveWorkerId,
        taskId: activeAttempt.taskId,
        attemptId: activeAttempt.attemptId,
        state: activeAttempt.state,
        ownerSession: activeAttempt.ownerSession ?? null,
      });
    }

    // Ownership guard (Phase 2 multi-AGY concurrency)
    let takenOverFrom = null;
    if (existingTask) {
      const ownership = assertTaskOwner(existingTask, callerOwner, { forceTakeover });
      takenOverFrom = ownership.takenOverFrom;
    } else {
      const ownership = assertWorkerOwner(worker, callerOwner, { forceTakeover });
      takenOverFrom = ownership.takenOverFrom;
    }

    // Access mode & workspace alignment guard
    const effectiveAccessMode = normalizeAccessMode(accessMode, existingTask?.accessMode ?? 'write');
    const effectiveWorkspacePath = workspacePath ?? existingTask?.workspacePath ?? null;
    if (config.requireWorkspaceMatch && !skipWorkspaceCheck) {
      if (!effectiveWorkspacePath) throw makeError('workspace-path-required');
      const rel = compareRoots(effectiveWorkspacePath, worker.roots);
      if (!WORKSPACE_COMPATIBLE_RELATIONS.has(rel)) {
        throw makeError('workspace-mismatch', {
          workspacePath: effectiveWorkspacePath,
          workerRoots: worker.roots,
          relation: rel,
        });
      }
    }

    // Exact multi-worker parallel conflict grading
    const workspaceConflict = evaluateWorkspaceConflict({
      effectiveWorkerId,
      effectiveWorkspacePath,
      effectiveAccessMode,
    });
    if (
      workspaceConflict.level === 'write_conflict' &&
      config.blockParallelWriteConflict &&
      !allowWriteConflict
    ) {
      throw makeError('workspace-write-conflict', {
        workerId: effectiveWorkerId,
        workspacePath: effectiveWorkspacePath,
        workspaceConflict,
      });
    }
    const workspaceConflictWarning = workspaceConflict.warning;

    let nextTask;
    let effectiveRoundKind;
    let prevAttempt = null;

    if (!existingTask) {
      if (roundKind && roundKind !== 'initial') {
        throw makeError('round-kind-requires-task-id');
      }
      const budgets = resolveBudgets({ maxStageRounds, maxTotalRounds }, config);
      effectiveRoundKind = 'initial';
      const newTaskId = randomUUID();
      const initStageTitle = stageTitle ?? title ?? null;
      nextTask = {
        taskId: newTaskId,
        workerId: effectiveWorkerId,
        title: title ?? null,
        objective: objective ?? null,
        acceptanceCriteria: acceptanceCriteria ?? null,
        workspacePath: effectiveWorkspacePath,
        accessMode: effectiveAccessMode,
        stage: 1,
        stageTitle: initStageTitle,
        stageRound: 1,
        maxStageRounds: budgets.maxStageRounds,
        round: 1,
        maxTotalRounds: budgets.maxTotalRounds,
        pauseAfterStage: Boolean(pauseAfterStage),
        stageAdvanceApproved: false,
        stages: [
          {
            stage: 1,
            title: initStageTitle,
            acceptanceCriteria: acceptanceCriteria ?? null,
            status: 'active',
            roundsUsed: 1,
            pauseAfterStage: Boolean(pauseAfterStage),
            completedNote: null,
            completedAt: null,
          },
        ],
        humanPolicy: humanPolicy ?? worker.humanPolicy ?? config.defaultHumanPolicy,
        ownerSession: callerOwner,
        status: 'active',
        pauseReason: null,
      };
    } else {
      if (TERMINAL_TASK_STATUSES.has(existingTask.status)) {
        throw makeError('task-already-terminal', { taskId: existingTask.taskId, status: existingTask.status });
      }
      effectiveRoundKind = roundKind ?? 'rework';
      if (!['rework', 'next_stage'].includes(effectiveRoundKind)) {
        throw makeError('invalid-round-kind', { roundKind: effectiveRoundKind });
      }
      const advanceApproved = approveStageAdvance === true || existingTask.stageAdvanceApproved === true;
      if (existingTask.status === 'paused_checkpoint' && !advanceApproved) {
        throw makeError('stage-checkpoint-requires-approval', {
          taskId: existingTask.taskId,
          stage: existingTask.stage,
          stageTitle: existingTask.stageTitle,
        });
      }
      if (effectiveRoundKind === 'next_stage' && existingTask.pauseAfterStage && !advanceApproved) {
        throw makeError('stage-checkpoint-requires-approval', {
          taskId: existingTask.taskId,
          stage: existingTask.stage,
          stageTitle: existingTask.stageTitle,
        });
      }

      prevAttempt = store.getLatestAttemptForTask(existingTask.taskId);
      if (prevAttempt?.state === 'needs_reconciliation') {
        throw makeError('attempt-needs-reconciliation', {
          taskId: existingTask.taskId,
          attemptId: prevAttempt.attemptId,
          state: prevAttempt.state,
        });
      }
      if (effectiveRoundKind === 'next_stage' && prevAttempt && !['result_available', 'accepted'].includes(prevAttempt.state)) {
        throw makeError('cannot-advance-stage-before-result', {
          taskId: existingTask.taskId,
          attemptId: prevAttempt.attemptId,
          state: prevAttempt.state,
        });
      }

      // Pre-next-dispatch human re-check (Phase 1 Requirement #4):
      // Catch any human prompt added in Desktop during AGY verification window!
      ingestHookEventsForWorker(effectiveWorkerId, null);
      let postVerifyNewTurns = [];
      if (prevAttempt?.matchedTurnId) {
        try {
          const recentPage = await adapter.listTurnsPage(effectiveWorkerId, { limit: 5, itemsView: 'summary' });
          const turns = recentPage?.data ?? [];
          const idx = turns.findIndex((t) => t.id === prevAttempt.matchedTurnId);
          if (idx > 0) {
            postVerifyNewTurns = turns.slice(0, idx).map((t) => ({
              turnId: t.id,
              status: t.status,
              userExcerpt: t.userText.slice(0, 400),
              assistantExcerpt: t.assistantText.slice(0, 400),
            }));
          }
        } catch {
          // Best effort pre-dispatch turn check.
        }
      }

      const freshPrev = prevAttempt ? store.getAttempt(prevAttempt.attemptId) : null;
      const hadNewTurnsAfterMatch =
        postVerifyNewTurns.length > (freshPrev?.newerHumanTurns?.length ?? 0);
      const effectivePolicy = humanPolicy ?? existingTask.humanPolicy;
      if (
        !acknowledgeHumanContext &&
        ((effectivePolicy === 'pause_on_human' && freshPrev?.humanParticipated) ||
          postVerifyNewTurns.length > 0 ||
          hadNewTurnsAfterMatch)
      ) {
        if (freshPrev && postVerifyNewTurns.length > 0) {
          store.updateAttempt(freshPrev.attemptId, { newerHumanTurns: postVerifyNewTurns });
        }
        throw makeError('human-context-requires-review', {
          taskId: existingTask.taskId,
          prevAttemptId: freshPrev?.attemptId ?? null,
          humanContextDelta: freshPrev?.humanContextDelta ?? [],
          newerHumanTurns: postVerifyNewTurns.length > 0 ? postVerifyNewTurns : freshPrev?.newerHumanTurns ?? [],
        });
      }

      const budgets = resolveBudgets({ maxStageRounds, maxTotalRounds }, config, existingTask);
      if (existingTask.round >= budgets.maxTotalRounds) {
        throw makeError('max-total-rounds-reached', {
          taskId: existingTask.taskId,
          round: existingTask.round,
          maxTotalRounds: budgets.maxTotalRounds,
        });
      }
      if (effectiveRoundKind === 'rework' && existingTask.stageRound >= budgets.maxStageRounds) {
        throw makeError('max-stage-rounds-reached', {
          taskId: existingTask.taskId,
          stage: existingTask.stage,
          stageRound: existingTask.stageRound,
          maxStageRounds: budgets.maxStageRounds,
        });
      }

      const stages = JSON.parse(JSON.stringify(existingTask.stages ?? []));
      let nextStage = existingTask.stage;
      let nextStageRound = existingTask.stageRound;
      let nextStageTitle = existingTask.stageTitle;
      let nextCriteria = acceptanceCriteria !== undefined ? acceptanceCriteria : existingTask.acceptanceCriteria;
      let nextPauseAfterStage = pauseAfterStage !== undefined ? Boolean(pauseAfterStage) : existingTask.pauseAfterStage;

      if (effectiveRoundKind === 'next_stage') {
        const cur = stages.find((s) => s.stage === existingTask.stage) ?? stages.at(-1);
        if (cur) {
          cur.status = 'completed';
          cur.roundsUsed = existingTask.stageRound;
          cur.completedNote = stageCompletionNote ?? cur.completedNote ?? null;
          cur.completedAt = new Date(now()).toISOString();
        }
        nextStage += 1;
        nextStageRound = 1;
        nextStageTitle = stageTitle ?? existingTask.stageTitle ?? existingTask.title ?? null;
        nextPauseAfterStage = Boolean(pauseAfterStage ?? false);
        stages.push({
          stage: nextStage,
          title: nextStageTitle,
          acceptanceCriteria: nextCriteria ?? null,
          status: 'active',
          roundsUsed: 1,
          pauseAfterStage: nextPauseAfterStage,
          completedNote: null,
          completedAt: null,
        });
      } else {
        nextStageRound += 1;
        if (stageTitle !== undefined) nextStageTitle = stageTitle;
        const cur = stages.find((s) => s.stage === nextStage) ?? stages.at(-1);
        if (cur) {
          cur.title = nextStageTitle;
          cur.acceptanceCriteria = nextCriteria ?? null;
          cur.status = 'active';
          cur.roundsUsed = nextStageRound;
          cur.pauseAfterStage = nextPauseAfterStage;
        }
      }

      nextTask = {
        ...existingTask,
        title: title !== undefined ? title : existingTask.title,
        objective: objective !== undefined ? objective : existingTask.objective,
        acceptanceCriteria: nextCriteria,
        workspacePath: effectiveWorkspacePath,
        accessMode: effectiveAccessMode,
        stage: nextStage,
        stageTitle: nextStageTitle,
        stageRound: nextStageRound,
        maxStageRounds: budgets.maxStageRounds,
        round: existingTask.round + 1,
        maxTotalRounds: budgets.maxTotalRounds,
        pauseAfterStage: nextPauseAfterStage,
        stageAdvanceApproved: false,
        stages,
        humanPolicy: effectivePolicy,
        ownerSession: takenOverFrom !== null ? callerOwner : existingTask.ownerSession,
        status: 'active',
        pauseReason: null,
      };
    }

    // Capture lightweight baseline turn ID before enqueue
    let afterTurnId = null;
    try {
      const top = await adapter.listTurnsPage(effectiveWorkerId, { limit: 1, itemsView: 'summary' });
      afterTurnId = top?.data?.[0]?.id ?? null;
    } catch {
      // Optional baseline; header anchoring still guarantees exact attribution.
    }

    const attemptId = randomUUID();
    const header = makeSubagentHeader({
      attemptId,
      taskId: nextTask.taskId,
      stage: nextTask.stage,
      stageRound: nextTask.stageRound,
      maxStageRounds: nextTask.maxStageRounds,
      round: nextTask.round,
      maxTotalRounds: nextTask.maxTotalRounds,
      accessMode: effectiveAccessMode,
    });

    const bodySections = [header];
    if (nextTask.title) bodySections.push(`任务：${nextTask.title}（阶段 ${nextTask.stage} · ${nextTask.stageRound}/${nextTask.maxStageRounds} 轮）`);
    if (effectiveAccessMode === 'read_only') {
      bodySections.push('[模式约束：本次为 read_only 只读审阅任务，仅允许阅读与分析，不得修改工作区文件。]');
    }
    if (effectiveRoundKind === 'initial' || effectiveRoundKind === 'next_stage') {
      if (nextTask.objective) bodySections.push(`目标：${nextTask.objective}`);
      if (nextTask.acceptanceCriteria) bodySections.push(`验收标准：${nextTask.acceptanceCriteria}`);
      if (stageCompletionNote) bodySections.push(`上阶段摘要：${stageCompletionNote}`);
    }
    bodySections.push(`指令：\n${instruction.trim()}`);
    bodySections.push('[汇报要求：完成后请给出简洁明确的结论、改动文件、验证命令与结果，以及未决风险。]');
    const fullPrompt = bodySections.join('\n\n');

    let handoffPath = null;
    let renderedPrompt = fullPrompt;
    const handoffThreshold = config.handoffThresholdChars ?? 20000;
    if (fullPrompt.length > handoffThreshold) {
      handoffPath = path.join(store.handoffsDir, `${attemptId}.md`);
      atomicText(handoffPath, fullPrompt + '\n');
      renderedPrompt = [
        header,
        `任务：${nextTask.title ?? nextTask.taskId}（完整指令已写入外部交接文件）`,
        ...(effectiveAccessMode === 'read_only'
          ? ['[模式约束：本次为 read_only 只读审阅任务，仅允许阅读与分析，不得修改工作区文件。]']
          : []),
        `请先读取完整任务指令文件：${handoffPath}`,
        `摘要提示：${instruction.trim().slice(0, 1000)}`,
        '[汇报要求：完成后请给出简洁明确的结论、改动文件、验证命令与结果，以及未决风险。]',
      ].join('\n\n');
    }

    const attemptWarnings = [
      workspaceConflictWarning,
      takenOverFrom ? `owner-taken-over-from:${takenOverFrom}` : null,
    ].filter(Boolean);
    const combinedWarning = attemptWarnings.length ? attemptWarnings.join(';') : null;

    const prevAttemptTransition =
      prevAttempt && prevAttempt.state === 'result_available'
        ? {
            attemptId: prevAttempt.attemptId,
            expectedState: 'result_available',
            nextState: effectiveRoundKind === 'next_stage' ? 'accepted' : 'rework_requested',
          }
        : null;

    // WAL Transaction 1: persist submitting intent (and transition prior attempt atomically) BEFORE calling native queue
    store.createTaskAndSubmittingAttempt({
      isNewTask: !existingTask,
      task: nextTask,
      prevAttemptTransition,
      attempt: {
        attemptId,
        taskId: nextTask.taskId,
        workerId: effectiveWorkerId,
        round: nextTask.round,
        stage: nextTask.stage,
        stageRound: nextTask.stageRound,
        roundKind: effectiveRoundKind,
        accessMode: effectiveAccessMode,
        instruction: instruction.trim(),
        renderedPrompt,
        handoffPath,
        afterTurnId,
        state: 'submitting',
        signalSeq: 0,
        signalSyncedSeq: 0,
        warning: combinedWarning,
        workspaceConflict,
        ownerSession: callerOwner ?? nextTask.ownerSession ?? null,
      },
    });

    if (callerOwner && (takenOverFrom !== null || !worker.ownerSession)) {
      store.updateWorkerOwner(effectiveWorkerId, callerOwner);
    }

    // Submit once to native queue
    let enqueueRes;
    try {
      enqueueRes = await adapter.enqueueMessage({
        threadId: effectiveWorkerId,
        message: renderedPrompt,
      });
    } catch (error) {
      if (error?.notSubmitted === true) {
        const code = error?.code ?? error?.message ?? 'codex-not-submitted';
        store.updateAttempt(attemptId, { state: 'failed', error: code }, { bumpSignal: true });
        if (prevAttemptTransition) {
          store.updateAttempt(prevAttemptTransition.attemptId, { state: 'result_available' });
        }
        if (!existingTask) {
          store.updateTask(nextTask.taskId, { status: 'cancelled', pauseReason: code });
        } else {
          store.updateTask(nextTask.taskId, {
            round: existingTask.round,
            stage: existingTask.stage,
            stageRound: existingTask.stageRound,
            stageTitle: existingTask.stageTitle,
            acceptanceCriteria: existingTask.acceptanceCriteria,
            accessMode: existingTask.accessMode,
            pauseAfterStage: existingTask.pauseAfterStage,
            stageAdvanceApproved: existingTask.stageAdvanceApproved,
            stages: existingTask.stages,
            status: existingTask.status,
          });
        }
        throw error;
      }

      // Uncertain submission (crash/timeout/receipt-unknown): mark submission_unknown and NEVER resend!
      const code = error?.code ?? error?.message ?? 'submission-outcome-unknown';
      store.updateAttempt(
        attemptId,
        { state: 'submission_unknown', error: code },
        { bumpSignal: true },
      );
      store.updateTask(nextTask.taskId, { status: 'paused_guard', pauseReason: code });
      syncAttemptArtifacts(attemptId);
      ensureReconcilerRunning();
      throw makeError('submission-outcome-unknown', {
        taskId: nextTask.taskId,
        attemptId,
        workerId: effectiveWorkerId,
        cause: code,
      });
    }

    // Transaction 2: Persist queueId -> queued (if this fails, DB stays 'submitting' and reconciler recovers cleanly without resend)
    try {
      store.updateAttempt(
        attemptId,
        { queueId: enqueueRes.queueId, state: 'queued' },
        { expectedStates: ['submitting'], bumpSignal: true },
      );
    } catch (error) {
      const code = error?.code ?? error?.message ?? 'queue-receipt-persist-failed';
      syncAttemptArtifacts(attemptId);
      ensureReconcilerRunning();
      throw makeError('queue-receipt-persist-failed', {
        taskId: nextTask.taskId,
        attemptId,
        workerId: effectiveWorkerId,
        queueId: enqueueRes.queueId,
        cause: code,
      });
    }

    const sig = syncAttemptArtifacts(attemptId);
    const reconciler = ensureReconcilerRunning();
    const attempt = store.getAttempt(attemptId);

    return {
      workerId: effectiveWorkerId,
      taskId: nextTask.taskId,
      attemptId,
      round: nextTask.round,
      stage: nextTask.stage,
      stageRound: nextTask.stageRound,
      maxStageRounds: nextTask.maxStageRounds,
      maxTotalRounds: nextTask.maxTotalRounds,
      roundKind: effectiveRoundKind,
      accessMode: effectiveAccessMode,
      ownerSession: attempt.ownerSession ?? null,
      takenOverFrom,
      budget: formatBudget(nextTask),
      queueId: enqueueRes.queueId,
      handoffPath,
      signalPath: sig.signalPath,
      afterSeq: attempt.signalSeq,
      watchCommand: buildWatchCommand(sig.signalPath, attempt.signalSeq),
      openDesktopUri: `codex://threads/${effectiveWorkerId}`,
      workspaceConflict,
      workspaceConflictWarning,
      reconciler,
    };
  }

  async function getStatus({ attemptId, taskId, workerId, ownerSession = null, includeFullReply = false } = {}) {
    const callerOwner = normalizeOwnerSession(ownerSession);
    let targetAttempt = null;
    if (attemptId) {
      targetAttempt = store.getAttempt(attemptId);
      if (!targetAttempt) throw makeError('attempt-not-found', { attemptId });
    } else if (taskId) {
      const task = store.getTask(taskId);
      if (!task) throw makeError('task-not-found', { taskId });
      targetAttempt = store.getLatestAttemptForTask(taskId);
    } else if (workerId) {
      targetAttempt = store.getActiveAttemptForWorker(workerId);
      if (!targetAttempt) {
        const latestTask = store.listTasks(50).find((t) => t.workerId === workerId);
        targetAttempt = latestTask ? store.getLatestAttemptForTask(latestTask.taskId) : null;
      }
    } else {
      const allTasks = store.listTasks(50);
      const ownedTask = callerOwner ? allTasks.find((t) => t.ownerSession === callerOwner) : null;
      const latestTask = ownedTask ?? allTasks[0];
      targetAttempt = latestTask ? store.getLatestAttemptForTask(latestTask.taskId) : null;
    }

    if (!targetAttempt) {
      return { hasAttempt: false, workers: store.listWorkers().filter((w) => w.status !== 'detached') };
    }

    const reconciled = await reconcileAttempt(targetAttempt.attemptId);
    const freshAttempt = reconciled.attempt;
    const task = store.getTask(freshAttempt.taskId);
    const worker = store.getWorker(freshAttempt.workerId);
    if (IN_FLIGHT_ATTEMPT_STATES.includes(freshAttempt.state)) {
      ensureReconcilerRunning();
    }

    const config = store.loadConfig();
    const maxExcerpt = config.maxReportExcerptChars ?? 12000;
    const rawReply = freshAttempt.formalReply ?? freshAttempt.candidateReply ?? null;
    const excerptRes = buildBoundedExcerpt(rawReply, maxExcerpt, { reportPath: freshAttempt.reportPath });
    const reportMeta = computeReportMeta(freshAttempt, rawReply, excerptRes);

    let attemptView = freshAttempt;
    if (!includeFullReply) {
      const needsReplyBound = typeof freshAttempt.formalReply === 'string' && freshAttempt.formalReply.length > maxExcerpt;
      const needsPromptBound = Boolean(freshAttempt.handoffPath) && typeof freshAttempt.renderedPrompt === 'string' && freshAttempt.renderedPrompt.length > 4000;
      if (needsReplyBound || needsPromptBound) {
        attemptView = {
          ...freshAttempt,
          ...(needsReplyBound
            ? {
                formalReply: excerptRes.text,
                formalReplyTruncated: true,
                formalReplyLength: freshAttempt.formalReply.length,
              }
            : {}),
          ...(needsPromptBound
            ? {
                renderedPrompt: buildBoundedExcerpt(freshAttempt.renderedPrompt, 4000, {
                  reportPath: freshAttempt.handoffPath,
                }).text,
              }
            : {}),
        };
      }
    }

    const terminal = !IN_FLIGHT_ATTEMPT_STATES.includes(freshAttempt.state);
    const sigPath = signalFilePath(freshAttempt.attemptId);
    return {
      hasAttempt: true,
      worker,
      task,
      budget: formatBudget(task),
      attempt: attemptView,
      reportMeta,
      abortSource: deriveAbortSource(freshAttempt),
      ownedByCaller: callerOwner ? (task?.ownerSession ?? freshAttempt.ownerSession) === callerOwner : null,
      latestSignal: reconciled.signal,
      signalPath: sigPath,
      afterSeq: freshAttempt.signalSeq,
      watchCommand: !terminal ? buildWatchCommand(sigPath, freshAttempt.signalSeq) : null,
    };
  }

  function readLocalAttemptReply(attempt, task, worker) {
    if (attempt.reportPath && fs.existsSync(attempt.reportPath)) {
      try {
        const md = fs.readFileSync(attempt.reportPath, 'utf8');
        const extracted = extractFormalReplyFromReportMarkdown(md);
        if (extracted !== null) {
          return { text: extracted, contentSource: 'local_report', archiveHit: true, reportBytes: Buffer.byteLength(md, 'utf8') };
        }
      } catch {
        // Fallback to DB column
      }
    }
    const fallback = attempt.formalReply ?? attempt.candidateReply ?? '';
    return {
      text: fallback,
      contentSource: fallback ? 'store_attempt' : 'empty',
      archiveHit: false,
      reportBytes: null,
    };
  }

  function formatArchiveTurn(attempt, { finalOnly, maxCharsPerTurn }) {
    const task = store.getTask(attempt.taskId);
    const worker = store.getWorker(attempt.workerId);
    const readRes = readLocalAttemptReply(attempt, task, worker);
    const assistantRes =
      Number.isInteger(maxCharsPerTurn) && maxCharsPerTurn > 0
        ? buildBoundedExcerpt(readRes.text, maxCharsPerTurn, { reportPath: attempt.reportPath })
        : { text: readRes.text, truncated: false, fullLength: readRes.text.length };
    const userRaw = attempt.instruction ?? '';
    const userRes =
      Number.isInteger(maxCharsPerTurn) && maxCharsPerTurn > 0
        ? buildBoundedExcerpt(userRaw, maxCharsPerTurn, { reportPath: attempt.handoffPath })
        : { text: userRaw, truncated: false, fullLength: userRaw.length };

    return {
      turnId: attempt.matchedTurnId ?? null,
      attemptId: attempt.attemptId,
      taskId: attempt.taskId,
      round: attempt.round,
      stage: attempt.stage,
      stageRound: attempt.stageRound,
      status: attempt.state,
      ...(finalOnly ? {} : { userText: userRes.text }),
      assistantText: assistantRes.text,
      truncated: assistantRes.truncated,
      fullLength: assistantRes.fullLength,
      archiveHit: readRes.archiveHit,
      contentSource: readRes.contentSource,
      reportPath: attempt.reportPath ?? null,
      reportBytes: readRes.reportBytes,
    };
  }

  async function readHistory({
    workerId,
    count = 3,
    cursor = null,
    source = 'auto',
    finalOnly = false,
    maxCharsPerTurn = null,
    attemptId = null,
    taskId = null,
    charOffset = 0,
    charLimit = null,
    section = 'all',
  } = {}) {
    if (!VALID_HISTORY_SOURCES.has(source)) {
      throw makeError('invalid-history-source', { source });
    }
    if (!VALID_REPORT_SECTIONS.has(section)) {
      throw makeError('invalid-report-section', { section });
    }

    // Mode 1: Single-report chunked slice by attemptId
    if (attemptId) {
      const attempt = store.getAttempt(attemptId);
      if (!attempt) throw makeError('attempt-not-found', { attemptId });
      if (workerId && attempt.workerId !== workerId) {
        throw makeError('attempt-worker-mismatch', { attemptId, expected: attempt.workerId, actual: workerId });
      }
      if (!Number.isInteger(charOffset) || charOffset < 0) {
        throw makeError('invalid-char-offset', { charOffset });
      }
      const config = store.loadConfig();
      const effectiveCharLimit =
        charLimit !== null && charLimit !== undefined ? charLimit : (config.maxReportExcerptChars ?? 12000);
      if (!Number.isInteger(effectiveCharLimit) || effectiveCharLimit < 1) {
        throw makeError('invalid-char-limit', { charLimit: effectiveCharLimit });
      }

      const task = store.getTask(attempt.taskId);
      const worker = store.getWorker(attempt.workerId);
      let markdownText = null;
      if (attempt.reportPath && fs.existsSync(attempt.reportPath)) {
        markdownText = fs.readFileSync(attempt.reportPath, 'utf8');
      } else if (attempt.state === 'result_available') {
        syncAttemptArtifacts(attempt.attemptId);
        const refreshed = store.getAttempt(attempt.attemptId);
        if (refreshed.reportPath && fs.existsSync(refreshed.reportPath)) {
          markdownText = fs.readFileSync(refreshed.reportPath, 'utf8');
        }
      }
      if (markdownText === null) {
        markdownText = buildReportMarkdown({ task, attempt, worker });
      }

      const sectionText = extractReportSection(markdownText, section, attempt);
      const totalChars = sectionText.length;
      const sliced = sectionText.slice(charOffset, charOffset + effectiveCharLimit);
      const nextCharOffset = charOffset + sliced.length < totalChars ? charOffset + sliced.length : null;
      const rawReply = attempt.formalReply ?? attempt.candidateReply ?? null;
      const excerptRes = buildBoundedExcerpt(rawReply, config.maxReportExcerptChars ?? 12000, {
        reportPath: attempt.reportPath,
      });

      return {
        workerId: attempt.workerId,
        attemptId: attempt.attemptId,
        taskId: attempt.taskId,
        source: 'local_report',
        section,
        reportPath: attempt.reportPath ?? null,
        totalChars,
        charOffset,
        charLimit: effectiveCharLimit,
        nextCharOffset,
        hasMore: nextCharOffset !== null,
        content: sliced,
        reportMeta: computeReportMeta(attempt, rawReply, excerptRes),
      };
    }

    // Derive workerId from taskId if omitted
    let effectiveWorkerId = workerId ?? null;
    let targetTask = null;
    if (taskId) {
      targetTask = store.getTask(taskId);
      if (!targetTask) throw makeError('task-not-found', { taskId });
      if (effectiveWorkerId && effectiveWorkerId !== targetTask.workerId) {
        throw makeError('task-worker-mismatch', { taskId, expected: targetTask.workerId, actual: effectiveWorkerId });
      }
      effectiveWorkerId = targetTask.workerId;
    }

    if (!effectiveWorkerId) throw makeError('worker-id-required');
    if (!Number.isInteger(count) || count < 1 || count > 20) throw makeError('invalid-turn-count');

    const isLocalCursor = typeof cursor === 'string' && cursor.startsWith('local:');
    if (source === 'reports' || targetTask !== null || isLocalCursor) {
      let offset = 0;
      if (cursor !== null && cursor !== undefined) {
        if (!isLocalCursor) throw makeError('invalid-history-cursor', { cursor });
        const rawOffset = cursor.slice(6);
        if (!/^\d+$/.test(rawOffset)) throw makeError('invalid-history-cursor', { cursor });
        offset = Number(rawOffset);
      }

      let attemptsPage;
      let hasMore;
      let totalCount;
      if (targetTask) {
        const all = store.listAttemptsForTask(targetTask.taskId).slice().reverse();
        totalCount = all.length;
        attemptsPage = all.slice(offset, offset + count);
        hasMore = offset + attemptsPage.length < totalCount;
      } else {
        const res = store.listAttemptsForWorker(effectiveWorkerId, { limit: count, offset });
        attemptsPage = res.attempts;
        hasMore = res.hasMore;
        totalCount = res.totalCount;
      }

      const nextCursor = hasMore ? `local:${offset + attemptsPage.length}` : null;
      const turns = attemptsPage
        .slice()
        .reverse()
        .map((att) => formatArchiveTurn(att, { finalOnly, maxCharsPerTurn }));

      return {
        workerId: effectiveWorkerId,
        ...(targetTask ? { taskId: targetTask.taskId } : {}),
        source: 'reports',
        itemsView: 'local_archive',
        cursor,
        nextCursor,
        hasMore,
        totalCount,
        turns,
      };
    }

    // Mode 3: Native app-server cursor pagination + local archive priority (source === 'auto' | 'native')
    let res;
    try {
      res = await adapter.listTurnsPage(effectiveWorkerId, { cursor, limit: count, itemsView: 'summary' });
    } catch (err) {
      if (source === 'auto' && !cursor) {
        const fallbackRes = store.listAttemptsForWorker(effectiveWorkerId, { limit: count, offset: 0 });
        const nextCursor = fallbackRes.hasMore ? `local:${fallbackRes.attempts.length}` : null;
        return {
          workerId: effectiveWorkerId,
          source: 'local_reports_fallback',
          fallbackReason: err?.code ?? err?.message ?? 'app-server-unavailable',
          itemsView: 'local_archive',
          cursor: null,
          nextCursor,
          hasMore: fallbackRes.hasMore,
          totalCount: fallbackRes.totalCount,
          turns: fallbackRes.attempts
            .slice()
            .reverse()
            .map((att) => formatArchiveTurn(att, { finalOnly, maxCharsPerTurn })),
        };
      }
      throw err;
    }

    const rawTurns = Array.isArray(res?.data) ? res.data : [];
    const archivedByTurnId =
      source !== 'native'
        ? store.getAttemptsByMatchedTurnIds(
            effectiveWorkerId,
            rawTurns.map((t) => t.id),
          )
        : new Map();

    let archiveHitsCount = 0;
    const turns = rawTurns
      .slice()
      .reverse()
      .map((t) => {
        const archived = archivedByTurnId.get(t.id) ?? null;
        let assistantFull = t.assistantText ?? '';
        let archiveHit = false;
        let contentSource = 'app_server_summary';
        let reportBytes = null;

        if (archived && archived.reportPath && fs.existsSync(archived.reportPath)) {
          try {
            const md = fs.readFileSync(archived.reportPath, 'utf8');
            const extracted = extractFormalReplyFromReportMarkdown(md);
            if (extracted !== null) {
              assistantFull = extracted;
              archiveHit = true;
              contentSource = 'local_report';
              reportBytes = Buffer.byteLength(md, 'utf8');
              archiveHitsCount += 1;
            }
          } catch {
            // Fall back to app-server summary
          }
        }

        const assistantRes =
          Number.isInteger(maxCharsPerTurn) && maxCharsPerTurn > 0
            ? buildBoundedExcerpt(assistantFull, maxCharsPerTurn, { reportPath: archived?.reportPath ?? null })
            : { text: assistantFull, truncated: false, fullLength: assistantFull.length };
        const userRaw = t.userText ?? '';
        const userRes =
          Number.isInteger(maxCharsPerTurn) && maxCharsPerTurn > 0
            ? buildBoundedExcerpt(userRaw, maxCharsPerTurn, { reportPath: archived?.handoffPath ?? null })
            : { text: userRaw, truncated: false, fullLength: userRaw.length };

        return {
          turnId: t.id,
          status: t.status,
          ...(finalOnly ? {} : { userText: userRes.text }),
          assistantText: assistantRes.text,
          truncated: assistantRes.truncated,
          fullLength: assistantRes.fullLength,
          archiveHit,
          contentSource,
          ...(archived
            ? {
                attemptId: archived.attemptId,
                taskId: archived.taskId,
                reportPath: archived.reportPath ?? null,
                reportBytes,
              }
            : {}),
        };
      });

    return {
      workerId: effectiveWorkerId,
      source,
      itemsView: 'summary',
      cursor,
      nextCursor: res?.nextCursor ?? null,
      hasMore: Boolean(res?.nextCursor),
      archiveHitsCount,
      turns,
    };
  }

  async function control({
    action,
    taskId,
    attemptId,
    workerId,
    note,
    maxStageRounds,
    maxTotalRounds,
    pauseAfterStage,
    approveStageAdvance,
    humanPolicy,
    configPatch,
    ownerSession = null,
    forceTakeover = false,
  } = {}) {
    if (action === 'update_config') {
      const config = store.saveConfig(configPatch ?? {});
      return { action, config };
    }

    const callerOwner = normalizeOwnerSession(ownerSession);

    if (action === 'release_owner') {
      let targetWorkerId = workerId ?? null;
      let targetTask = taskId ? store.getTask(taskId) : null;
      if (!targetTask && attemptId) {
        const att = store.getAttempt(attemptId);
        if (att) targetTask = store.getTask(att.taskId);
      }
      if (targetTask) {
        targetWorkerId = targetWorkerId ?? targetTask.workerId;
      }
      if (!targetWorkerId) throw makeError('worker-id-required');
      const worker = store.getWorker(targetWorkerId);
      if (!worker || worker.status === 'detached') {
        throw makeError('worker-not-attached', { workerId: targetWorkerId });
      }
      const inFlight = store.getActiveAttemptForWorker(targetWorkerId);
      if (inFlight && !forceTakeover) {
        throw makeError('worker-has-inflight-attempt', {
          workerId: targetWorkerId,
          attemptId: inFlight.attemptId,
          state: inFlight.state,
        });
      }
      const ownership = targetTask
        ? assertTaskOwner(targetTask, callerOwner, { forceTakeover })
        : assertWorkerOwner(worker, callerOwner, { forceTakeover });

      const updatedWorker = store.updateWorkerOwner(targetWorkerId, null);
      let updatedTask = targetTask;
      if (targetTask) {
        updatedTask = store.updateTask(targetTask.taskId, { ownerSession: null });
      } else {
        for (const t of store.listActiveTasksForWorker(targetWorkerId)) {
          if (!t.ownerSession || t.ownerSession === callerOwner || forceTakeover) {
            store.updateTask(t.taskId, { ownerSession: null });
          }
        }
      }
      return {
        action,
        worker: updatedWorker,
        task: updatedTask,
        releasedFrom: ownership.takenOverFrom ?? callerOwner,
      };
    }

    let task = taskId ? store.getTask(taskId) : null;
    if (!task && attemptId) {
      const att = store.getAttempt(attemptId);
      if (att) task = store.getTask(att.taskId);
    }
    if (!task && workerId) {
      const att = store.getActiveAttemptForWorker(workerId);
      if (att) task = store.getTask(att.taskId);
      if (!task) {
        task = store.listTasks(50).find((t) => t.workerId === workerId) ?? null;
      }
    }
    if (!task) throw makeError('task-not-found', { taskId, attemptId, workerId });

    const ownership = assertTaskOwner(task, callerOwner, { forceTakeover });
    const latestAttempt = attemptId ? store.getAttempt(attemptId) : store.getLatestAttemptForTask(task.taskId);
    const config = store.loadConfig();

    if (action === 'update_task') {
      if (TERMINAL_TASK_STATUSES.has(task.status)) {
        throw makeError('task-already-terminal', { taskId: task.taskId, status: task.status });
      }
      const patch = {};
      if (maxStageRounds !== undefined || maxTotalRounds !== undefined) {
        const b = resolveBudgets({ maxStageRounds, maxTotalRounds }, config, task);
        patch.maxStageRounds = b.maxStageRounds;
        patch.maxTotalRounds = b.maxTotalRounds;
      }
      if (pauseAfterStage !== undefined) patch.pauseAfterStage = Boolean(pauseAfterStage);
      if (humanPolicy !== undefined) patch.humanPolicy = humanPolicy;
      if (approveStageAdvance === true) {
        patch.stageAdvanceApproved = true;
        if (task.status === 'paused_checkpoint') {
          patch.status = 'awaiting_verification';
          patch.pauseReason = null;
        }
      }
      if (ownership.takenOverFrom !== null) {
        patch.ownerSession = callerOwner;
        if (callerOwner) store.updateWorkerOwner(task.workerId, callerOwner);
      }
      const updated = store.updateTask(task.taskId, patch);
      return {
        action,
        task: updated,
        budget: formatBudget(updated),
        takenOverFrom: ownership.takenOverFrom,
      };
    }

    if (action === 'accept') {
      if (latestAttempt && IN_FLIGHT_ATTEMPT_STATES.includes(latestAttempt.state)) {
        throw makeError('cannot-accept-while-inflight', {
          taskId: task.taskId,
          attemptId: latestAttempt.attemptId,
          state: latestAttempt.state,
        });
      }
      if (latestAttempt && latestAttempt.state === 'result_available') {
        store.updateAttempt(latestAttempt.attemptId, { state: 'accepted' }, { bumpSignal: true });
        syncAttemptArtifacts(latestAttempt.attemptId);
      }
      const stages = JSON.parse(JSON.stringify(task.stages ?? []));
      const cur = stages.find((s) => s.stage === task.stage) ?? stages.at(-1);
      if (cur) {
        cur.status = 'completed';
        cur.completedNote = note ?? cur.completedNote ?? null;
        cur.completedAt = new Date(now()).toISOString();
      }
      const updated = store.updateTask(task.taskId, {
        status: 'completed',
        pauseReason: null,
        stageAdvanceApproved: false,
        stages,
        ...(ownership.takenOverFrom !== null ? { ownerSession: callerOwner } : {}),
      });
      return {
        action,
        task: updated,
        budget: formatBudget(updated),
        attempt: latestAttempt ? store.getAttempt(latestAttempt.attemptId) : null,
        takenOverFrom: ownership.takenOverFrom,
      };
    }

    if (action === 'pause_checkpoint') {
      if (TERMINAL_TASK_STATUSES.has(task.status)) {
        throw makeError('task-already-terminal', { taskId: task.taskId, status: task.status });
      }
      if (latestAttempt && IN_FLIGHT_ATTEMPT_STATES.includes(latestAttempt.state)) {
        throw makeError('cannot-checkpoint-while-inflight', {
          taskId: task.taskId,
          attemptId: latestAttempt.attemptId,
          state: latestAttempt.state,
        });
      }
      if (latestAttempt && latestAttempt.state === 'result_available') {
        store.updateAttempt(latestAttempt.attemptId, { state: 'accepted' }, { bumpSignal: true });
        syncAttemptArtifacts(latestAttempt.attemptId);
      }
      const stages = JSON.parse(JSON.stringify(task.stages ?? []));
      const cur = stages.find((s) => s.stage === task.stage) ?? stages.at(-1);
      if (cur) {
        cur.status = 'completed';
        cur.completedNote = note ?? cur.completedNote ?? null;
        cur.completedAt = new Date(now()).toISOString();
      }
      const updated = store.updateTask(task.taskId, {
        status: 'paused_checkpoint',
        pauseReason: 'stage-checkpoint',
        stageAdvanceApproved: false,
        stages,
        ...(ownership.takenOverFrom !== null ? { ownerSession: callerOwner } : {}),
      });
      return {
        action,
        task: updated,
        budget: formatBudget(updated),
        attempt: latestAttempt ? store.getAttempt(latestAttempt.attemptId) : null,
        takenOverFrom: ownership.takenOverFrom,
      };
    }

    if (action === 'detach_supervision' || action === 'cancel') {
      if (latestAttempt && IN_FLIGHT_ATTEMPT_STATES.includes(latestAttempt.state)) {
        store.updateAttempt(
          latestAttempt.attemptId,
          { state: 'cancelled', error: 'supervision-detached-native-may-continue' },
          { bumpSignal: true },
        );
        syncAttemptArtifacts(latestAttempt.attemptId);
      }
      const updated = store.updateTask(task.taskId, {
        status: 'cancelled',
        pauseReason: 'supervision-detached',
        stageAdvanceApproved: false,
        ...(ownership.takenOverFrom !== null ? { ownerSession: callerOwner } : {}),
      });
      return {
        action: 'detach_supervision',
        nativeTurnInterrupted: false,
        note: '已停止监督循环并唤醒守望者；受 Codex Desktop 边界限制，原生桌面中已启动的轮次可能继续执行。',
        task: updated,
        budget: formatBudget(updated),
        attempt: latestAttempt ? store.getAttempt(latestAttempt.attemptId) : null,
        takenOverFrom: ownership.takenOverFrom,
      };
    }

    throw makeError('invalid-control-action', { action });
  }

  function close() {
    store.close();
  }

  return {
    store,
    signalsDir: resolvedSignalsDir,
    inspectEnvironment,
    manageSession,
    sendToWorker,
    reconcileAttempt,
    reconcileAllInFlight,
    syncAttemptArtifacts,
    getStatus,
    readHistory,
    control,
    ensureReconcilerRunning,
    writeHeartbeat,
    close,
  };
}

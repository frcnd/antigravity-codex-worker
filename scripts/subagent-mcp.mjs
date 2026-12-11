import fs from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { z } from 'zod';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';

import { createSubagentEngine } from './subagent-engine.mjs';
import { GLOBAL_SUBAGENT_SIGNALS_ROOT } from './subagent-watch.mjs';

const projectRoot = path.resolve(import.meta.dirname, '..');
const subagentVersion = fs.readFileSync(path.join(projectRoot, 'VERSION'), 'utf8').trim();

const ERROR_HINTS = {
  'codex-cli-not-found': '本机未找到 codex CLI 可执行文件，请确认已安装 Codex Desktop 或 codex CLI。',
  'worker-id-required': '必须提供已附着的 workerId（Codex 线程 UUID），可先调 codex_worker_session(action="list"|"attach")。',
  'worker-not-attached': '该 workerId 尚未附着或已 detach，请先调 codex_worker_session(action="attach")。',
  'worker-already-has-inflight-attempt': '该 Worker 当前已有在途受监督 Attempt，禁止并发派发同一线程；请先调 codex_worker_status 查看进度，或附加/新建另一个 Worker 并行工作。',
  'pending-submission-needs-reconciliation': '该 Worker 存在提交状态未知（submitting/submission_unknown）的 Attempt，严禁重发！请先调 codex_worker_status 只读对账恢复。',
  'submission-outcome-unknown': '已向 Codex 提交请求但本地回执确认中断，严禁自动重发！请调 codex_worker_status(attemptId=...) 只读核对是否已入队或执行。',
  'queue-receipt-persist-failed': '原生队列入队成功但本地持久化异常，严禁重发；请调 codex_worker_status(attemptId=...) 核对恢复。',
  'workspace-path-required': '当前开启了工作区对齐校验，首轮派发必须提供 workspacePath（经用户明确授权可传 skipWorkspaceCheck=true）。',
  'workspace-mismatch': '当前工作区与该 Worker 线程项目根目录不一致，请改派匹配的 Worker 或经用户确认传 skipWorkspaceCheck=true。',
  'human-context-requires-review': '检测到该 Worker 存在执行中人工补充要求或独立追问新轮次（newerHumanTurns/humanContextDelta）。请先阅读相关上下文并向用户确认，再传 acknowledgeHumanContext=true 继续派发。',
  'stage-checkpoint-requires-approval': '当前任务停在阶段检查点等待放行，请向用户汇报本阶段成果并获准后传 approveStageAdvance=true。',
  'max-stage-rounds-reached': '本阶段已达单阶段返工轮次上限；若需继续返工请调 codex_worker_control 提高 maxStageRounds，若当前阶段已通过请传 roundKind="next_stage"。',
  'max-total-rounds-reached': '已达本任务总轮次上限；如用户同意继续，请先调 codex_worker_control 提高 maxTotalRounds。',
  'session-mutation-requires-user-confirmation': '新建（spawn）或分支（fork）Codex 线程须先征得用户明确同意并传入 confirmUserApproved=true。',
  'worker-has-inflight-attempt': '该 Worker 仍有在途 Attempt，不能直接 detach 或释放归属；请先等待完成或调 codex_worker_control(action="detach_supervision")。',
  'workspace-write-conflict': '检测到同一 worktree/重叠工作区存在另一在途 write Worker（当前配置 blockParallelWriteConflict=true）。可改用 accessMode="read_only"、等待对端完成，或显式传 allowWriteConflict=true 放行。',
  'task-owner-mismatch': '该 Task 已由其他 AGY 会话（ownerSession）持有，禁止越权修改；请核对归属，确需接管时传 forceTakeover=true。',
  'worker-owned-by-other-session': '该 Worker 当前由其他 AGY 会话持有或尚有未结 Task，禁止越权派发或解绑；可等待释放、另选/新建 Worker，或显式传 forceTakeover=true 接管。',
  'codex-model-not-found': 'Codex 未识别所选 modelId，请先通过 codex_worker_session(action="catalog") 确认可用模型。',
  'codex-spawn-unconfirmed': '新建 Codex 线程未能确认项目或模型归属，请调 codex_worker_session(action="list") 核对。',
  'codex-fork-receipt-mismatch': '分支线程创建回执与父线程模型或提供方不一致，请调 codex_worker_session(action="list") 核对新线程。',
  'attempt-needs-reconciliation': '上一轮 Attempt 处于 needs_reconciliation 待核对状态，请先调 codex_worker_status 只读对账解决冲突后再继续。',
  'cannot-accept-while-inflight': '当前仍有在途 Attempt 尚未结束，不能直接验收结项；请等待完成或先 detach_supervision。',
  'cannot-checkpoint-while-inflight': '当前仍有在途 Attempt 尚未结束，不能直接打阶段检查点；请先等待完成。',
  'task-already-terminal': '该 Task 已处于终态（completed 或 cancelled），不可再继续派发或修改预算。',
  'cannot-advance-stage-before-result': '当前阶段最后一轮尚未产出可用结果，不能推进至 next_stage。',
  'invalid-access-mode': 'accessMode 仅支持 "write" 或 "read_only"。',
  'invalid-owner-session': 'ownerSession 必须是不含换行/空字符且不超过 128 字符的非空标识。',
  'invalid-history-cursor': '历史游标格式无效；本地归档游标须为 "local:<非负整数>"，原生游标请原样透传上次返回的 nextCursor。',
  'invalid-history-source': 'source 仅支持 "auto"、"reports" 或 "native"。',
  'invalid-report-section': 'section 仅支持 "all"、"formal_reply"、"summary" 或 "human_delta"。',
  'attempt-worker-mismatch': '指定 attemptId 不属于该 workerId。',
};

function okResult(summaryText, structured) {
  return {
    content: [
      {
        type: 'text',
        text: `${summaryText}\n\n${JSON.stringify(structured, null, 2)}`,
      },
    ],
    structuredContent: structured,
  };
}

function errResult(error) {
  const code = error?.code ?? error?.message ?? 'subagent-operation-failed';
  const hint = ERROR_HINTS[code] ?? '请检查参数与 Worker 状态后重试，严禁盲目重发消息。';
  const structured = {
    error: code,
    hint,
    ...(error?.workerId !== undefined ? { workerId: error.workerId } : {}),
    ...(error?.taskId !== undefined ? { taskId: error.taskId } : {}),
    ...(error?.attemptId !== undefined ? { attemptId: error.attemptId } : {}),
    ...(error?.prevAttemptId !== undefined ? { prevAttemptId: error.prevAttemptId } : {}),
    ...(error?.state !== undefined ? { state: error.state } : {}),
    ...(error?.cause !== undefined ? { cause: error.cause } : {}),
    ...(error?.humanContextDelta !== undefined ? { humanContextDelta: error.humanContextDelta } : {}),
    ...(error?.newerHumanTurns !== undefined ? { newerHumanTurns: error.newerHumanTurns } : {}),
    ...(error?.workspacePath !== undefined ? { workspacePath: error.workspacePath } : {}),
    ...(error?.workerRoots !== undefined ? { workerRoots: error.workerRoots } : {}),
    ...(error?.relation !== undefined ? { relation: error.relation } : {}),
    ...(error?.expectedOwner !== undefined ? { expectedOwner: error.expectedOwner } : {}),
    ...(error?.actualOwner !== undefined ? { actualOwner: error.actualOwner } : {}),
    ...(error?.activeTaskId !== undefined ? { activeTaskId: error.activeTaskId } : {}),
    ...(error?.activeTaskStatus !== undefined ? { activeTaskStatus: error.activeTaskStatus } : {}),
    ...(error?.ownerSession !== undefined ? { ownerSession: error.ownerSession } : {}),
    ...(error?.workspaceConflict !== undefined ? { workspaceConflict: error.workspaceConflict } : {}),
    ...(error?.sessionId !== undefined ? { sessionId: error.sessionId } : {}),
    ...(error?.stage !== undefined ? { stage: error.stage } : {}),
    ...(error?.stageTitle !== undefined ? { stageTitle: error.stageTitle } : {}),
  };
  return {
    isError: true,
    content: [
      {
        type: 'text',
        text: `错误 [${code}]: ${hint}\n\n${JSON.stringify(structured, null, 2)}`,
      },
    ],
    structuredContent: structured,
  };
}

function wrapHandler(fn) {
  return async (args) => {
    try {
      return await fn(args ?? {});
    } catch (error) {
      return errResult(error);
    }
  };
}

export function resolveSubagentMcpOptions({
  env = process.env,
  repoRoot = projectRoot,
} = {}) {
  const resolvedRepoRoot = path.resolve(repoRoot);
  const repoWatch = path.join(resolvedRepoRoot, 'scripts', 'subagent-watch.mjs');
  const envWatch = env.CODEX_SUBAGENT_WATCH_SCRIPT?.trim();
  let watchScriptPath = repoWatch;
  if (envWatch && fs.existsSync(path.resolve(envWatch))) {
    watchScriptPath = path.resolve(envWatch);
  }

  const signalsDir = env.CODEX_SUBAGENT_SIGNALS_DIR?.trim()
    ? path.resolve(env.CODEX_SUBAGENT_SIGNALS_DIR.trim())
    : GLOBAL_SUBAGENT_SIGNALS_ROOT;

  return {
    watchScriptPath,
    signalsDir,
    reconcilerScriptPath: path.join(resolvedRepoRoot, 'scripts', 'subagent-reconciler.mjs'),
  };
}

/**
 * Create the standalone stdio MCP server exposing the 6 Codex Subagent tools.
 */
export function createSubagentMcpServer(engine) {
  const server = new McpServer({
    name: 'codex-subagent',
    version: subagentVersion,
  });

  server.registerTool(
    'codex_worker_inspect',
    {
      title: 'Inspect Standalone Codex Subagent Runtime',
      description:
        'Check dynamic runtime capabilities, hook configuration/trust/health, attached Workers, active Tasks, in-flight Attempts, and reconciler lease without requiring 43187.',
      inputSchema: {
        workspacePath: z
          .string()
          .optional()
          .describe('Optional workspace path to evaluate alignment and parallel concurrency against attached Workers.'),
        ownerSession: z
          .string()
          .optional()
          .describe('Optional caller AGY session ID to annotate ownedByCaller status on Workers and Tasks.'),
      },
    },
    wrapHandler(async ({ workspacePath, ownerSession }) => {
      const result = await engine.inspectEnvironment({ workspacePath, ownerSession });
      const summary = `Standalone Mode | canQueue=${result.capabilities.canQueue} | StopHook=${result.capabilities.hooks?.Stop?.trusted ? 'trusted' : 'untrusted'} | Workers=${result.workers.length} | InFlight=${result.inFlightAttempts.length} | WriteActive=${result.workspaceConcurrency?.activeWriteWorkers ?? 0} | ReadOnlyActive=${result.workspaceConcurrency?.activeReadOnlyWorkers ?? 0}`;
      return okResult(summary, result);
    }),
  );

  server.registerTool(
    'codex_worker_session',
    {
      title: 'Manage Codex Desktop Worker Sessions',
      description:
        'List, attach, detach, open in Codex Desktop, inspect catalog/fork points, or (with confirmUserApproved=true) spawn/fork a standalone Codex Worker thread.',
      inputSchema: {
        action: z
          .enum(['list', 'attach', 'detach', 'open_desktop', 'catalog', 'fork_preview', 'spawn', 'fork'])
          .describe('Worker session action.'),
        workerId: z.string().optional().describe('Codex thread UUID (Worker ID).'),
        name: z.string().optional().describe('Optional display name override for attached/spawned/forked Worker.'),
        search: z.string().optional().describe('Optional search query for action="list".'),
        limit: z.number().int().min(1).max(100).optional().describe('Max sessions returned for action="list".'),
        workspacePath: z.string().optional().describe('Workspace path for matching project or checking alignment.'),
        projectId: z.string().optional().describe('Target Codex project ID for spawn.'),
        modelId: z.string().optional().describe('Target Codex model ID for spawn.'),
        prompt: z.string().optional().describe('Initial lightweight non-approval handoff prompt for spawn.'),
        lastTurnId: z.string().optional().describe('Turn ID to fork from for action="fork".'),
        humanPolicy: z.enum(['co_drive', 'pause_on_human']).optional().describe('Default co-driving policy for this Worker.'),
        ownerSession: z.string().optional().describe('Caller AGY session ID for multi-AGY ownership isolation.'),
        forceTakeover: z.boolean().optional().describe('Explicitly take over Worker ownership from another AGY session.'),
        confirmUserApproved: z.boolean().optional().describe('MUST be true for spawn or fork after explicit user confirmation.'),
        openInDesktop: z.boolean().optional().describe('Open spawned/forked thread in Codex Desktop via codex:// deep link (default true).'),
      },
    },
    wrapHandler(async (args) => {
      const result = await engine.manageSession(args);
      return okResult(`已执行 Worker 会话操作 action=${result.action}`, result);
    }),
  );

  server.registerTool(
    'codex_worker_send',
    {
      title: 'Send Supervised Task or Rework to Worker',
      description:
        'Dispatch a new Task or continue rework/next_stage on an attached Codex Desktop Worker with strict attemptId/WAL tracking, parallel write-conflict grading, ownership guard, and zero-token watchCommand.',
      inputSchema: {
        instruction: z.string().min(1).describe('Concrete instruction for Codex.'),
        workerId: z.string().optional().describe('Target attached Worker thread UUID (optional if taskId provided).'),
        taskId: z.string().optional().describe('Existing Task UUID for rework or next_stage.'),
        title: z.string().optional().describe('Short task title.'),
        objective: z.string().optional().describe('Overall task objective.'),
        acceptanceCriteria: z.string().optional().describe('Verification criteria for the current stage.'),
        workspacePath: z.string().optional().describe('Workspace path for alignment check.'),
        accessMode: z.enum(['write', 'read_only']).optional().describe('Declare whether this attempt writes files ("write", default) or only reads/reviews ("read_only").'),
        allowWriteConflict: z.boolean().optional().describe('Explicitly allow dispatching when blockParallelWriteConflict=true detects an active peer write Worker.'),
        roundKind: z.enum(['initial', 'rework', 'next_stage']).optional().describe('Dispatch kind.'),
        stageTitle: z.string().optional().describe('Current or next stage title.'),
        stageCompletionNote: z.string().optional().describe('Verification summary of completed stage when next_stage.'),
        maxStageRounds: z.number().int().min(1).optional().describe('Max rounds for current stage.'),
        maxTotalRounds: z.number().int().min(1).optional().describe('Total budget across stages.'),
        pauseAfterStage: z.boolean().optional().describe('Require checkpoint approval before advancing past this stage.'),
        approveStageAdvance: z.boolean().optional().describe('Confirm advancing past stage checkpoint.'),
        humanPolicy: z.enum(['co_drive', 'pause_on_human']).optional().describe('Co-driving human policy override.'),
        skipWorkspaceCheck: z.boolean().optional().describe('Skip workspace match guard with explicit user approval.'),
        acknowledgeHumanContext: z.boolean().optional().describe('Acknowledge observed human steering or newer human turns before continuing.'),
        ownerSession: z.string().optional().describe('Caller AGY session ID for multi-AGY ownership isolation.'),
        forceTakeover: z.boolean().optional().describe('Explicitly take over Task/Worker ownership from another AGY session.'),
      },
    },
    wrapHandler(async (args) => {
      const result = await engine.sendToWorker(args);
      const conflictBanner =
        result.workspaceConflict && result.workspaceConflict.level !== 'none'
          ? ` [${result.workspaceConflict.level}: ${result.workspaceConflict.detail}]`
          : '';
      return okResult(
        `已向 Worker ${result.workerId} (${result.accessMode}) 派发阶段 ${result.stage} 第 ${result.stageRound}/${result.maxStageRounds} 轮（总 ${result.round}/${result.maxTotalRounds} 轮，attemptId=${result.attemptId}）。${conflictBanner}请立即在标准沙箱后台运行 watchCommand 并结束本轮 turn 等待唤醒。`,
        result,
      );
    }),
  );

  server.registerTool(
    'codex_worker_status',
    {
      title: 'Check Subagent Task & Attempt Status',
      description:
        'Reconcile Hook events and structured summary history, regenerate missing reports/signals, and return separated Worker/Task/Attempt state, humanContextDelta, fullReportPath, and watchCommand.',
      inputSchema: {
        attemptId: z.string().optional().describe('Target Attempt UUID.'),
        taskId: z.string().optional().describe('Target Task UUID.'),
        workerId: z.string().optional().describe('Target Worker thread UUID.'),
        ownerSession: z.string().optional().describe('Optional caller AGY session ID to resolve default latest Task and compute ownedByCaller.'),
        includeFullReply: z.boolean().optional().describe('If true, include full formalReply even when exceeding maxReportExcerptChars (default false).'),
      },
    },
    wrapHandler(async (args) => {
      const result = await engine.getStatus(args);
      if (!result.hasAttempt) {
        return okResult(`暂无 Attempt 记录（已附着 Workers: ${result.workers.length}）`, result);
      }
      const a = result.attempt;
      return okResult(
        `Task ${a.taskId} (${result.task.status}) | Attempt ${a.attemptId} (${a.state}) | humanParticipated=${a.humanParticipated} | newerHumanTurns=${a.newerHumanTurns.length}`,
        result,
      );
    }),
  );

  server.registerTool(
    'codex_worker_history',
    {
      title: 'Read Clean Structured Worker History & Local Reports',
      description:
        'Read cursor-paginated clean (user, final_assistant) turns preferring lossless local reports/ archives, or slice a specific attemptId report by charOffset/charLimit/section.',
      inputSchema: {
        workerId: z.string().optional().describe('Target Codex Worker thread UUID (optional when taskId or attemptId is provided).'),
        count: z.number().int().min(1).max(20).optional().describe('Number of turns per page (1-20, default 3).'),
        cursor: z.string().optional().describe('Pagination cursor returned as nextCursor by a previous call (or "local:<offset>" for local reports).'),
        source: z.enum(['auto', 'reports', 'native']).optional().describe('Read source: "auto" (native pagination + local reports priority, default), "reports" (SQLite/reports only), or "native" (app-server only).'),
        finalOnly: z.boolean().optional().describe('If true, omit user prompts and return assistant replies only.'),
        maxCharsPerTurn: z.number().int().min(100).optional().describe('Bound per-turn text length (defaults to config maxReportExcerptChars unless fullText=true).'),
        fullText: z.boolean().optional().describe('If true, do not apply default per-turn truncation bound.'),
        attemptId: z.string().optional().describe('Read/slice a specific Attempt local report directly without calling app-server.'),
        taskId: z.string().optional().describe('Read paginated local archive turns scoped to a specific Task UUID.'),
        charOffset: z.number().int().min(0).optional().describe('Character offset when slicing a single attemptId report (default 0).'),
        charLimit: z.number().int().min(100).optional().describe('Character chunk size when slicing a single attemptId report (defaults to maxReportExcerptChars).'),
        section: z.enum(['all', 'formal_reply', 'summary', 'human_delta']).optional().describe('Report section to slice when attemptId is provided (default "all").'),
      },
    },
    wrapHandler(async (args) => {
      const config = engine.store.loadConfig();
      const effectiveMaxChars =
        !args.attemptId && args.maxCharsPerTurn === undefined && args.fullText !== true
          ? (config.maxReportExcerptChars ?? 12000)
          : args.maxCharsPerTurn;
      const result = await engine.readHistory({
        ...args,
        maxCharsPerTurn: effectiveMaxChars,
      });
      if (args.attemptId) {
        return okResult(
          `已读取 Attempt ${result.attemptId} 本地报告片段（section=${result.section}, offset=${result.charOffset}, chars=${result.content.length}/${result.totalChars}, hasMore=${result.hasMore}）`,
          result,
        );
      }
      return okResult(
        `已获取 Worker ${result.workerId} ${result.turns.length} 轮历史（source=${result.source}, hasMore=${result.hasMore}）`,
        result,
      );
    }),
  );

  server.registerTool(
    'codex_worker_control',
    {
      title: 'Control Subagent Task, Acceptance, Budgets, Ownership, or Config',
      description:
        'Accept a verified result, update task budgets/humanPolicy/checkpoints, release AGY ownership, detach supervision honestly, or hot-update subagent config.',
      inputSchema: {
        action: z
          .enum(['accept', 'update_task', 'pause_checkpoint', 'detach_supervision', 'cancel', 'release_owner', 'update_config'])
          .describe('Control action.'),
        taskId: z.string().optional().describe('Target Task UUID.'),
        attemptId: z.string().optional().describe('Target Attempt UUID.'),
        workerId: z.string().optional().describe('Target Worker UUID.'),
        note: z.string().optional().describe('Acceptance or checkpoint note.'),
        maxStageRounds: z.number().int().min(1).optional().describe('Updated maxStageRounds.'),
        maxTotalRounds: z.number().int().min(1).optional().describe('Updated maxTotalRounds.'),
        pauseAfterStage: z.boolean().optional().describe('Require stage checkpoint approval.'),
        approveStageAdvance: z.boolean().optional().describe('Approve advancing past paused_checkpoint.'),
        humanPolicy: z.enum(['co_drive', 'pause_on_human']).optional().describe('Updated human policy for task.'),
        ownerSession: z.string().optional().describe('Caller AGY session ID for ownership validation or release_owner.'),
        forceTakeover: z.boolean().optional().describe('Explicitly take over or force-release ownership from another AGY session.'),
        configPatch: z.record(z.any()).optional().describe('Partial config object for action="update_config".'),
      },
    },
    wrapHandler(async (args) => {
      const result = await engine.control(args);
      return okResult(`已执行 Subagent 控制操作 action=${result.action}`, result);
    }),
  );

  return server;
}

async function main() {
  const engine = createSubagentEngine(resolveSubagentMcpOptions());
  void engine.reconcileAllInFlight().catch(() => {});
  if (engine.store.listInFlightAttempts().length > 0) {
    engine.ensureReconcilerRunning();
  }

  const server = createSubagentMcpServer(engine);
  const transport = new StdioServerTransport();

  let shuttingDown = false;
  const shutdown = async () => {
    if (shuttingDown) return;
    shuttingDown = true;
    engine.close();
    await server.close().catch(() => {});
  };

  process.once('SIGINT', () => void shutdown());
  process.once('SIGTERM', () => void shutdown());
  process.stdin.once('end', () => void shutdown());

  await server.connect(transport);
}

export function runCli() {
  main().catch((error) => {
    console.error(`[codex-subagent-mcp] fatal: ${error?.message ?? error}`);
    process.exitCode = 1;
  });
}

if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) {
  runCli();
}

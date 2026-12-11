---
name: codex-subagent
description: >-
  Use AGY as the orchestrator driving native Codex Desktop sessions as reusable Workers/Subagents
  combining push-based lifecycle hooks, structured summary
  history verification, co-driving human-in-the-loop context tracking, and zero-token silent waiting.
---

# Codex Subagent 桌面编排指南（Standalone-First）

AGY 通过 `codex-subagent_csub` 下的 6 个 MCP 工具调度本地 **Codex Desktop 原生线程**干活，同时完整保留人类在 Codex 桌面实时观看、点审批、随时发图/插话共驾的能力。

---

## 一、核心原则（不可违背）

1. **绝不盲目重发（No Resend）**：遇到 `submission-outcome-unknown`、`pending-submission-needs-reconciliation`、`worker-already-has-inflight-attempt` 或 `reconciler_stale` 时，**严禁**重新派发。必须调用 `codex_worker_status(attemptId/workerId)` 只读对账恢复（SQLite WAL + 原生队列 + 结构化历史会保证单次派发幂等收敛）。
2. **正式结构化历史优先，绝不轻信口头汇报**：收到 `result_available`（含 `replyExcerpt` 与 `fullReportPath`）后，若回复超长按需读取 `fullReportPath`；然后**必须亲自**用只读工具检查工作区 `git status` / `git diff` / 改动文件与验证结果，再决定验收或返工。
3. **尊重人类共驾与增量上下文（`humanContextDelta` / `newerHumanTurns`）**：
   - 人类在 Codex 桌面点“批准权限”或补充图片/指导不会导致卡死锁席，Codex 仍会完成当前轮并向 AGY 汇报。
   - **若汇报中带有 `humanContextDelta`（执行中人工追加要求）或 `newerHumanTurns`（另有新人类追问）**，务必先阅读新上下文，避免用旧验收标准否定人类刚下达的修改；如需继续自动派发下一轮，先向用户核对或明确结合新要求后传 `acknowledgeHumanContext=true`。
4. **标准沙箱零 Token 静默等待**：派发后拿到非空 `watchCommand`，直接在默认标准沙箱下调用 `run_command`（`WaitMsBeforeAsync: 500`，合理 `NotificationTimeoutSeconds: 1800`），简短告知用户正在等待对应 Worker 完成后**立即结束本轮 turn**。
5. **诚实能力边界**：独立 `app-server` 看不到桌面内存实时态；`codex_worker_control(action="detach_supervision")` 仅停止监督并唤醒守望者，不会谎称强行终止了桌面正在跑的原生轮次。若遇到 `queued_waiting` 提示且桌面尚未打开目标线程，提示用户点击 `openDesktopUri`（或调用 `codex_worker_session(action="open_desktop")`）。

---

## 二、标准编排闭环

1. **环境体检与选定 Worker**：
   - 调用 `codex_worker_inspect(workspacePath="<当前工作区>")` 检查动态 `capabilities`（`canQueue`、各 Hook `configured`/`trusted` 状态）与已附着 Workers。
   - 若尚未附着目标 Worker：用 `codex_worker_session(action="list", workspacePath=...)` 查看已有桌面线程并 `attach`，或经用户明确同意（`confirmUserApproved=true`）通过 `spawn` / `fork` 创建新 Worker。
2. **派发任务（`codex_worker_send`）**：
   - 传入 `workerId`、`workspacePath`、`title`、`objective`、`acceptanceCriteria`、`instruction`（支持双预算 `maxStageRounds`、`maxTotalRounds` 与阶段检查点 `pauseAfterStage`）。
   - **并行写冲突精确分级（`accessMode`）**：只读审阅务必传 `accessMode="read_only"`（多只读 Worker 并行无冲突告警）；改动文件传默认 `accessMode="write"`，同 worktree 多写返回 `workspace-write-conflict` 分级告警（可通过 `blockParallelWriteConflict=true` 硬拦截并用 `allowWriteConflict=true` 放行），同仓不同 worktree 返回 `same_repo_advisory`。
   - **多 AGY 并发归属防护（`ownerSession`）**：多 AGY 会话并发调度时传入自身 `ownerSession`，拦截其他会话越权改写或抢占同一 Worker；交接/释放时可调用 `codex_worker_control(action="release_owner")` 或显式传 `forceTakeover=true`。
   - 若需续轮：传同一 `taskId`，同阶段返工用 `roundKind="rework"`，跨阶段推进用 `roundKind="next_stage"` 并附 `stageCompletionNote`（遇 `paused_checkpoint` 先调 `update_task(approveStageAdvance=true)` 或直接传 `approveStageAdvance=true`）。
   - 启动 `watchCommand` 后台静默守望后结束 turn。
3. **历史分页与大报告分段回读（`codex_worker_history`）**：
   - 支持游标分页（`cursor` / `nextCursor`）、优先回读本地 `reports/<attemptId>.md` 归档（`source="auto"` 或纯本地 `source="reports"` / `taskId`），避免大报告或离线场景上下文过载；也可按 `attemptId` + `section`（`all|formal_reply|summary|human_delta`）+ `charOffset`/`charLimit` 分片读取。
4. **唤醒后分类处置**：
   - `result_available`：核对 `warning`、`humanContextDelta`、`newerHumanTurns` 与 `reportMeta`，按需读 `fullReportPath` 或调用 `codex_worker_history(attemptId=...)` 分片读取，独立验货工作区改动。全部通过则调 `codex_worker_control(action="accept", taskId=..., note=...)` 正式结项；需返工或推进下一阶段则继续 `codex_worker_send`。
   - `waiting_approval`：提醒用户去 Codex 桌面确认审批弹窗，继续沿最新 `watchCommand` 静默等待。
   - `queued_waiting`：提示用户可能在桌面尚未打开该线程（可辅助调 `open_desktop`），或上一轮停止后需点击桌面「继续」，继续静默等待，**绝不重发**。
   - `reconciler_stale` / `watch_timeout`：立即调用 `codex_worker_status(attemptId=...)` 触发自愈对账并按返回的最新 `watchCommand` 续等。
   - `aborted`（含 `abortSource="Interrupt_hook"` 或 `rollout_turn_aborted`）/ `failed` / `needs_reconciliation` / `submission_unknown`：如实汇报详情与人类后续轮次，确认现状后再决定下一步。

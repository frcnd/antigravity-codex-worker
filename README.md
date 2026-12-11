# antigravity-codex-worker

Drive native Codex Desktop sessions as reusable subagent workers from Antigravity — with full desktop visibility, live monitoring, and human-in-the-loop takeover.

在 Antigravity 中将 Codex Desktop 原生会话作为可复用 Subagent Worker 调度，保留完整桌面会话以便随时监控、审批与人工接管。

插件标识为 `codex-subagent`。下文将 Antigravity 简称为 AGY。项目采用 [MIT 许可证](LICENSE)。

## 在 Windows 上安装

准备 Node.js 22.12 或更高版本、npm、PowerShell 7、AGY，以及已登录且支持 `codex queue` 的 Codex Desktop。从解压后的包根目录运行：

```powershell
pwsh -NoProfile -File ./scripts/install-subagent-plugin.ps1
$plugin = Join-Path $HOME '.gemini/config/plugins/codex-subagent'
node "$plugin/scripts/install-codex-hooks.mjs" --install
node "$plugin/scripts/install-codex-hooks.mjs" --doctor
```

安装器按锁文件安装依赖，需要能访问 npm registry 或已有相应缓存。在 Codex Desktop 中确认信任新 Hook，再运行一次 `--doctor` 检查各事件的 `configured` 和 `trusted`。重新加载 AGY 插件后即可使用。自定义安装目录可传 `-TargetDir`，目录名应为 `codex-subagent`。

## 派发第一个任务

在 AGY 中选择一个测试项目，调用 `codex_worker_inspect` 检查环境，用 `codex_worker_session` 的 `list`、`attach` 操作选定该项目的桌面会话。调用 `codex_worker_send`，传入会话的 `workerId`、相同的 `workspacePath`、`accessMode="read_only"` 和指令“仅回复 HELLO-SUBAGENT”。保存返回的 `attemptId`。

运行返回的 `watchCommand` 等待结果，用 `codex_worker_status` 查询该 `attemptId`，从 `codex_worker_history` 读取 `section="formal_reply"`。核对回信后用 `codex_worker_control` 的 `accept` 结项。如果派发结果不明，继续查询原任务。更多操作见 [AGY 操作指南](skills/codex-subagent/SKILL.md)。

任务数据库与报告默认保存在 `~/.codex-subagent/`。该目录可能含任务正文和会话回复。测试环境可设置 `CODEX_SUBAGENT_HOME`，使用独立的数据目录。

## 卸载

先结束在途任务，关闭使用此插件的 MCP 进程，再运行：

```powershell
node "$plugin/scripts/install-codex-hooks.mjs" --uninstall
pwsh -NoProfile -File "$plugin/scripts/install-subagent-plugin.ps1" -TargetDir "$plugin" -Uninstall
```

卸载后，任务数据库与报告仍在原数据目录。

## 开发与测试

在包根目录执行 `npm ci --ignore-scripts` 和 `npm test`。锁定的 SQLite 依赖自带 Windows 预编译模块。测试使用临时目录和合成任务。真实桌面验收需要单独选定一个测试会话。

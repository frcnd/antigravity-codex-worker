import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import {
  withServer,
  readCodexCreationCatalog,
  startCodexThread,
  previewCodexFork,
  forkCodexThread,
  checkCodexFork,
} from './codex-create-thread.mjs';
import { openCodexThread, openCodexComposer } from './codex-new-session.mjs';
import { messagesFromTurn, itemText } from './codex-fork-context.mjs';
import { listNativeSessions, resolveNativeSession } from './native-sessions-index.mjs';
import { inspectCodexHooks, HOOK_EVENTS } from './install-codex-hooks.mjs';

const MAX_ROLLOUT_TAIL_BYTES = 256 * 1024;
const MAX_ROLLOUT_LINE_CHARS = 128 * 1024;

function makeError(code, extra = {}) {
  const err = new Error(code);
  err.code = code;
  Object.assign(err, extra);
  return err;
}

function defaultCodexHome(env = process.env, homedir = os.homedir()) {
  return env?.CODEX_HOME?.trim() ? path.resolve(env.CODEX_HOME.trim()) : path.join(homedir, '.codex');
}

export function resolveCodexCli({
  run = execFileSync,
  installRoot = path.join(process.env.LOCALAPPDATA ?? path.join(os.homedir(), 'AppData', 'Local'), 'OpenAI/Codex/bin'),
} = {}) {
  let cli = '';
  try {
    cli = run(
      'pwsh.exe',
      ['-NoProfile', '-NonInteractive', '-Command', '(Get-Command codex -CommandType Application -ErrorAction Stop | Select-Object -First 1).Source'],
      { encoding: 'utf8', windowsHide: true, timeout: 10000, stdio: ['ignore', 'pipe', 'pipe'] },
    ).trim();
  } catch {}

  if (!cli && fs.existsSync(installRoot)) {
    const candidates = fs
      .readdirSync(installRoot, { withFileTypes: true })
      .filter((d) => d.isDirectory())
      .map((d) => path.join(installRoot, d.name, 'codex.exe'))
      .filter((f) => fs.existsSync(f));
    if (candidates.length === 1) {
      cli = candidates[0];
    } else if (candidates.length > 1) {
      throw makeError('codex-cli-installation-ambiguous');
    }
  }

  if (!cli && process.platform === 'win32') {
    try {
      const lookup = String.raw`
        $ErrorActionPreference = 'Stop'
        $base = 'HKCU:\Software\Classes\Local Settings\Software\Microsoft\Windows\CurrentVersion\AppModel\Repository\Packages'
        $packages = @(Get-ChildItem -LiteralPath $base | Where-Object PSChildName -Like 'OpenAI.Codex_*')
        if ($packages.Count -ne 1) { exit 3 }
        $root = (Get-ItemProperty -LiteralPath $packages[0].PSPath).PackageRootFolder
        $exe = Join-Path $root 'app\resources\codex.exe'
        if (!(Test-Path -LiteralPath $exe -PathType Leaf)) { exit 3 }
        [Console]::OutputEncoding = [Text.UTF8Encoding]::new($false)
        $exe
      `;
      cli = run(
        'powershell.exe',
        ['-NoProfile', '-NonInteractive', '-EncodedCommand', Buffer.from(lookup, 'utf16le').toString('base64')],
        { encoding: 'utf8', windowsHide: true, timeout: 8000, stdio: ['ignore', 'pipe', 'pipe'] },
      ).trim();
    } catch {}
  }

  if (!cli || !fs.existsSync(cli)) {
    throw makeError('codex-cli-not-found');
  }
  return cli;
}

export function normalizeStructuredTurn(turn, threadId) {
  const items = Array.isArray(turn?.items) ? turn.items : [];
  const userMessages = items
    .filter((i) => i?.type === 'userMessage')
    .map((i) => ({ id: i.id ?? null, text: itemText(i) }))
    .filter((m) => m.text.length > 0);
  const userText = userMessages.map((m) => m.text).join('\n\n');

  let assistantText = '';
  if (turn?.status === 'completed') {
    const extracted = messagesFromTurn(turn, 0, threadId);
    const assistant = extracted.find((m) => m.role === 'assistant');
    if (assistant) {
      assistantText = assistant.text;
    }
  }
  if (!assistantText) {
    const agentItems = items.filter((i) => i?.type === 'agentMessage' && itemText(i).trim());
    const finalItem =
      agentItems.find((i) => ['final', 'final_answer', 'finalAnswer'].includes(i?.phase)) ??
      agentItems.filter((i) => String(i?.phase ?? '').toLowerCase() !== 'commentary').at(-1) ??
      null;
    if (finalItem) assistantText = itemText(finalItem);
  }

  return {
    id: turn?.id ?? null,
    status: turn?.status ?? 'unknown',
    itemCount: items.length,
    userMessages,
    userText,
    assistantText,
  };
}

/**
 * Tail-scan a rollout JSONL file safely (bounded to last 256 KiB and skipping huge lines)
 * purely to verify whether a given turn_id has an explicit turn_aborted / task_aborted event.
 */
export function checkRolloutTurnAborted(rolloutPath, turnId) {
  if (!rolloutPath || !turnId || !fs.existsSync(rolloutPath)) {
    return { checked: false, aborted: false, reason: 'rollout-unavailable' };
  }
  const fd = fs.openSync(rolloutPath, 'r');
  try {
    const size = fs.fstatSync(fd).size;
    if (size === 0) return { checked: true, aborted: false, reason: null };
    const start = Math.max(0, size - MAX_ROLLOUT_TAIL_BYTES);
    const len = size - start;
    const buf = Buffer.alloc(len);
    const bytesRead = fs.readSync(fd, buf, 0, len, start);
    if (bytesRead <= 0) return { checked: false, aborted: false, reason: 'rollout-read-empty' };
    let text = buf.subarray(0, bytesRead).toString('utf8');
    if (start > 0) {
      const nl = text.indexOf('\n');
      text = nl >= 0 ? text.slice(nl + 1) : '';
    }
    const lines = text.split(/\r?\n/).filter(Boolean);
    for (let i = lines.length - 1; i >= 0; i -= 1) {
      const line = lines[i];
      if (line.length > MAX_ROLLOUT_LINE_CHARS) continue;
      if (!line.includes(turnId)) continue;
      let rec;
      try {
        rec = JSON.parse(line);
      } catch {
        continue;
      }
      if (
        rec?.type === 'event_msg' &&
        rec.payload?.turn_id === turnId &&
        ['turn_aborted', 'task_aborted'].includes(rec.payload?.type)
      ) {
        return {
          checked: true,
          aborted: true,
          reason: rec.payload?.reason ?? rec.payload.type,
        };
      }
    }
    return { checked: true, aborted: false, reason: null };
  } finally {
    fs.closeSync(fd);
  }
}

/**
 * Create the standalone native Codex adapter (no 43187 runtime dependency).
 */
export function createCodexAdapter({
  codexHome = defaultCodexHome(),
  runExec = execFileSync,
} = {}) {
  let cachedCli = null;

  function getCli() {
    if (cachedCli && fs.existsSync(cachedCli)) return cachedCli;
    cachedCli = resolveCodexCli({ run: runExec });
    return cachedCli;
  }

  return {
    resolveCli: getCli,

    async listSessions({ search = '', limit = 30 } = {}) {
      return listNativeSessions({ kind: 'codex', home: codexHome }, { search, limit });
    },

    async resolveSession(sessionId) {
      return resolveNativeSession({ kind: 'codex', home: codexHome }, sessionId);
    },

    async getCatalog() {
      return readCodexCreationCatalog();
    },

    async openDesktop(threadId) {
      return openCodexThread(threadId);
    },

    async openComposer(projectId) {
      return openCodexComposer(projectId);
    },

    async createSession({ project, modelId, prompt, onIdentify = () => {} }) {
      return startCodexThread({ project, modelId, prompt, onIdentify });
    },

    async forkPreview({ parentId }) {
      return previewCodexFork({ parentId });
    },

    async forkSession(input) {
      return forkCodexThread(input);
    },

    async checkFork({ sessionId, parentId, lastTurnId, projectId, expectedModel }) {
      return checkCodexFork({ sessionId, parentId, lastTurnId, projectId, expectedModel });
    },

    async enqueueMessage({ threadId, message }) {
      let cli;
      try {
        cli = getCli();
      } catch (err) {
        throw Object.assign(err, { notSubmitted: true });
      }
      const out = runExec(cli, ['queue', '--thread', threadId, '--message', message], {
        encoding: 'utf8',
        windowsHide: true,
        timeout: 20000,
        stdio: ['ignore', 'pipe', 'pipe'],
      });
      const queueId = /Queued message ([a-f0-9-]{36})/.exec(out)?.[1] ?? null;
      if (!queueId) {
        throw makeError('codex-queue-receipt-unknown', { stdout: out });
      }
      return { queueId, stdout: out.trim() };
    },

    async listTurnsPage(threadId, { cursor = null, limit = 10, itemsView = 'summary' } = {}) {
      return withServer(undefined, async (rpc) => {
        const res = await rpc(
          'thread/turns/list',
          { threadId, cursor, limit, sortDirection: 'desc', itemsView },
          'codex-turns-list-failed',
        );
        const rawTurns = Array.isArray(res?.data) ? res.data : [];
        return {
          data: rawTurns.map((t) => normalizeStructuredTurn(t, threadId)),
          nextCursor: res?.nextCursor ?? null,
        };
      });
    },

    async listQueue(threadId) {
      return withServer(undefined, async (rpc) => {
        const res = await rpc('thread/queue/list', { threadId }, 'codex-queue-list-failed');
        return {
          data: Array.isArray(res?.data) ? res.data : [],
          nextCursor: res?.nextCursor ?? null,
        };
      });
    },

    async readTurnFullUsers(threadId, targetTurnId, { maxPages = 3 } = {}) {
      return withServer(undefined, async (rpc) => {
        let cursor = null;
        for (let p = 0; p < maxPages; p += 1) {
          const res = await rpc(
            'thread/turns/list',
            { threadId, cursor, limit: 3, sortDirection: 'desc', itemsView: 'full' },
            'codex-turns-full-failed',
          );
          const turns = Array.isArray(res?.data) ? res.data : [];
          const found = turns.find((t) => t?.id === targetTurnId);
          if (found) {
            const items = Array.isArray(found.items) ? found.items : [];
            return items
              .filter((i) => i?.type === 'userMessage')
              .map((i) => ({ id: i.id ?? null, text: itemText(i) }))
              .filter((m) => m.text.length > 0);
          }
          if (!res?.nextCursor) break;
          cursor = res.nextCursor;
        }
        return [];
      });
    },

    checkRolloutAborted(rolloutPath, turnId) {
      return checkRolloutTurnAborted(rolloutPath, turnId);
    },

    inspectCapabilities({ hookHealth = {} } = {}) {
      let canQueue = false;
      let cliPath = null;
      let cliError = null;
      try {
        cliPath = getCli();
        canQueue = true;
      } catch (err) {
        cliError = err?.code ?? err?.message ?? 'codex-cli-not-found';
      }

      const hookInspect = inspectCodexHooks({ codexHome });
      const hooks = {};
      for (const eventName of HOOK_EVENTS) {
        const ev = hookInspect.events?.[eventName] ?? { supported: true, configured: false, trusted: false };
        hooks[eventName] = {
          supported: Boolean(ev.supported),
          configured: Boolean(ev.configured),
          trusted: Boolean(ev.trusted),
          timeout: ev.timeout ?? null,
          lastObservedAt: hookHealth[eventName]?.lastObservedAt ?? null,
        };
      }

      return {
        canQueue,
        cliPath,
        cliError,
        canReadStructuredHistory: canQueue,
        canObserveLiveStatus: false,
        canInterruptNativeTurn: false,
        hooksPath: hookInspect.hooksPath,
        hooks,
      };
    },
  };
}

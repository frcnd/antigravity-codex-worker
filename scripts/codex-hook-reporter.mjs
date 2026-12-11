import { pathToFileURL } from 'node:url';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { randomUUID } from 'node:crypto';

function parseArgs(argv) {
  let cliEvent = 'unknown';
  let subagentRoot = process.env.CODEX_SUBAGENT_HOME?.trim() || path.join(os.homedir(), '.codex-subagent');
  for (let i = 0; i < argv.length; i += 1) {
    if (argv[i] === '--event' && argv[i + 1]) {
      cliEvent = argv[i + 1];
      i += 1;
    } else if (argv[i] === '--home' && argv[i + 1]) {
      subagentRoot = path.resolve(argv[i + 1]);
      i += 1;
    }
  }
  return { cliEvent, subagentRoot: path.resolve(subagentRoot) };
}

function logError(subagentRoot, message) {
  try {
    const logsDir = path.join(subagentRoot, 'logs');
    fs.mkdirSync(logsDir, { recursive: true });
    fs.appendFileSync(
      path.join(logsDir, 'hook-errors.log'),
      `[${new Date().toISOString()}] ${message}\n`,
      'utf8',
    );
  } catch {
    // Never throw from hook error logger.
  }
}

function isTrackedSession(subagentRoot, sessionId) {
  if (typeof sessionId !== 'string' || !/^[a-f0-9-]{36}$/i.test(sessionId)) {
    return false;
  }
  const trackedPath = path.join(subagentRoot, 'tracked-workers.json');
  if (!fs.existsSync(trackedPath)) return false;
  try {
    const data = JSON.parse(fs.readFileSync(trackedPath, 'utf8'));
    if (!Array.isArray(data?.workerIds)) return false;
    const target = sessionId.toLowerCase();
    return data.workerIds.some((id) => typeof id === 'string' && id.toLowerCase() === target);
  } catch {
    return false;
  }
}

export function processHookStdin(rawInput, { cliEvent = 'unknown', subagentRoot } = {}) {
  const root = path.resolve(
    subagentRoot || process.env.CODEX_SUBAGENT_HOME?.trim() || path.join(os.homedir(), '.codex-subagent'),
  );
  let payload;
  try {
    payload = rawInput && rawInput.trim() ? JSON.parse(rawInput) : null;
  } catch (err) {
    logError(root, `json-parse-failed: ${err?.message ?? err}`);
    return { recorded: false, reason: 'invalid-json' };
  }

  const sessionId = payload?.session_id;
  if (!isTrackedSession(root, sessionId)) {
    return { recorded: false, reason: 'untracked-session' };
  }

  try {
    const workerDir = path.join(root, 'events', sessionId.toLowerCase());
    fs.mkdirSync(workerDir, { recursive: true });
    const nowMs = Date.now();
    const receivedAt = new Date(nowMs).toISOString();
    const fileName = `${String(nowMs).padStart(15, '0')}-${randomUUID()}.json`;
    const finalPath = path.join(workerDir, fileName);
    const tmpPath = `${finalPath}.${randomUUID()}.tmp`;
    const record = {
      schemaVersion: 1,
      receivedAt,
      cliEvent: payload?.hook_event_name || cliEvent,
      payload,
    };
    fs.writeFileSync(tmpPath, JSON.stringify(record) + '\n', { encoding: 'utf8', flag: 'wx' });
    fs.renameSync(tmpPath, finalPath);
    return { recorded: true, filePath: finalPath };
  } catch (err) {
    logError(root, `event-write-failed: ${err?.message ?? err}`);
    return { recorded: false, reason: 'write-failed' };
  }
}

function main() {
  const { cliEvent, subagentRoot } = parseArgs(process.argv.slice(2));
  let raw = '';
  try {
    raw = fs.readFileSync(0, 'utf8');
  } catch (err) {
    logError(subagentRoot, `stdin-read-failed: ${err?.message ?? err}`);
    process.stdout.write('{}\n');
    return;
  }
  processHookStdin(raw, { cliEvent, subagentRoot });
  process.stdout.write('{}\n');
}

export function runCli() {
  try {
    main();
  } catch {
    process.stdout.write('{}\n');
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) {
  runCli();
}

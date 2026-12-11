import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { fileURLToPath, pathToFileURL } from 'node:url';

export const HOOK_EVENTS = ['Stop', 'PermissionRequest', 'UserPromptSubmit', 'Interrupt'];
const REPORTER_MARKER = 'codex-hook-reporter.mjs';
const TIMEOUT_BY_EVENT = {
  Stop: 5,
  PermissionRequest: 5,
  UserPromptSubmit: 5,
  Interrupt: 3,
};

function defaultCodexHome(homedir = os.homedir(), env = process.env) {
  return env?.CODEX_HOME?.trim() ? path.resolve(env.CODEX_HOME.trim()) : path.join(homedir, '.codex');
}

function defaultReporterPath() {
  return path.resolve(path.dirname(fileURLToPath(import.meta.url)), 'codex-hook-reporter.mjs');
}

function atomicJson(filePath, value) {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  const temp = `${filePath}.${randomUUID()}.tmp`;
  fs.writeFileSync(temp, JSON.stringify(value, null, 2) + '\n', { encoding: 'utf8', flag: 'wx' });
  fs.renameSync(temp, filePath);
}

function isManagedHookEntry(entry) {
  return (
    entry &&
    entry.type === 'command' &&
    typeof entry.command === 'string' &&
    entry.command.includes(REPORTER_MARKER)
  );
}

function quoteCommandArg(p) {
  return /\s/.test(p) ? `"${p}"` : p;
}

function makeManagedCommand(eventName, reporterScriptPath, subagentHome = null) {
  const base = `node ${quoteCommandArg(path.resolve(reporterScriptPath))} --event ${eventName}`;
  if (subagentHome) {
    return `${base} --home ${quoteCommandArg(path.resolve(subagentHome))}`;
  }
  return base;
}

function readHooksFile(hooksPath) {
  if (!fs.existsSync(hooksPath)) return { hooks: {} };
  const parsed = JSON.parse(fs.readFileSync(hooksPath, 'utf8'));
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new Error('invalid-hooks-json');
  }
  if (!parsed.hooks || typeof parsed.hooks !== 'object' || Array.isArray(parsed.hooks)) {
    parsed.hooks = {};
  }
  return parsed;
}

export function parseCodexHookTrustState(configTomlText) {
  const entries = new Map();
  if (typeof configTomlText !== 'string' || !configTomlText) return entries;
  let currentKey = null;
  for (const rawLine of configTomlText.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || line.startsWith('#')) continue;
    const sectionMatch = /^\[hooks\.state\.(?:'([^']+)'|"([^"]+)")\]$/.exec(line);
    if (sectionMatch) {
      currentKey = sectionMatch[1] ?? sectionMatch[2];
      if (!entries.has(currentKey)) entries.set(currentKey, { trustedHash: null, enabled: true });
      continue;
    }
    if (line.startsWith('[')) {
      currentKey = null;
      continue;
    }
    if (!currentKey) continue;
    const hashMatch = /^trusted_hash\s*=\s*"([^"]+)"/.exec(line);
    if (hashMatch) {
      entries.get(currentKey).trustedHash = hashMatch[1];
      continue;
    }
    const enabledMatch = /^enabled\s*=\s*(true|false)/.exec(line);
    if (enabledMatch) {
      entries.get(currentKey).enabled = enabledMatch[1] === 'true';
    }
  }
  return entries;
}

function normalizePathKey(p) {
  const resolved = path.resolve(p);
  return process.platform === 'win32' ? resolved.toLowerCase() : resolved;
}

function toSnakeCaseEvent(eventName) {
  return String(eventName)
    .replace(/([a-z0-9])([A-Z])/g, '$1_$2')
    .toLowerCase();
}

export function inspectCodexHooks({ codexHome = defaultCodexHome() } = {}) {
  const resolvedCodexHome = path.resolve(codexHome);
  const hooksPath = path.join(resolvedCodexHome, 'hooks.json');
  const configTomlPath = path.join(resolvedCodexHome, 'config.toml');

  let parsedHooks = { hooks: {} };
  let hooksReadError = null;
  if (fs.existsSync(hooksPath)) {
    try {
      parsedHooks = readHooksFile(hooksPath);
    } catch (err) {
      hooksReadError = err?.message ?? 'invalid-hooks-json';
    }
  }

  const trustMap = fs.existsSync(configTomlPath)
    ? parseCodexHookTrustState(fs.readFileSync(configTomlPath, 'utf8'))
    : new Map();
  const normalizedTrust = new Map();
  for (const [key, val] of trustMap.entries()) {
    normalizedTrust.set(normalizePathKey(key), val);
  }

  const events = {};
  for (const eventName of HOOK_EVENTS) {
    const groups = Array.isArray(parsedHooks.hooks?.[eventName]) ? parsedHooks.hooks[eventName] : [];
    let configured = false;
    let trusted = false;
    let command = null;
    let timeout = null;

    for (let gIdx = 0; gIdx < groups.length; gIdx += 1) {
      const inner = Array.isArray(groups[gIdx]?.hooks) ? groups[gIdx].hooks : [];
      for (let hIdx = 0; hIdx < inner.length; hIdx += 1) {
        const entry = inner[hIdx];
        if (!isManagedHookEntry(entry)) continue;
        configured = true;
        command = entry.command;
        timeout = entry.timeout ?? null;
        const snakeKey = normalizePathKey(`${hooksPath}:${toSnakeCaseEvent(eventName)}:${gIdx}:${hIdx}`);
        const flatKey = normalizePathKey(`${hooksPath}:${eventName.toLowerCase()}:${gIdx}:${hIdx}`);
        const stateEntry = normalizedTrust.get(snakeKey) ?? normalizedTrust.get(flatKey);
        if (stateEntry && stateEntry.trustedHash && stateEntry.enabled !== false) {
          trusted = true;
        }
        break;
      }
      if (configured) break;
    }

    events[eventName] = {
      supported: true,
      configured,
      trusted,
      timeout,
      command,
    };
  }

  return {
    hooksPath,
    hooksFileExists: fs.existsSync(hooksPath),
    hooksReadError,
    events,
  };
}

export function installCodexHooks({
  codexHome = defaultCodexHome(),
  reporterScriptPath = defaultReporterPath(),
  subagentHome = null,
} = {}) {
  const resolvedCodexHome = path.resolve(codexHome);
  const hooksPath = path.join(resolvedCodexHome, 'hooks.json');
  const root = readHooksFile(hooksPath);

  for (const eventName of HOOK_EVENTS) {
    const existingGroups = Array.isArray(root.hooks[eventName]) ? root.hooks[eventName] : [];
    const cleanedGroups = existingGroups
      .map((group) => {
        if (!group || typeof group !== 'object') return null;
        const inner = Array.isArray(group.hooks) ? group.hooks.filter((h) => !isManagedHookEntry(h)) : [];
        return inner.length > 0 ? { ...group, hooks: inner } : null;
      })
      .filter(Boolean);

    const managedEntry = {
      type: 'command',
      command: makeManagedCommand(eventName, reporterScriptPath, subagentHome),
      timeout: TIMEOUT_BY_EVENT[eventName] ?? 5,
    };

    if (eventName === 'PermissionRequest') {
      const wildcardGroup = cleanedGroups.find((g) => g.matcher === '.*');
      if (wildcardGroup) {
        wildcardGroup.hooks.push(managedEntry);
      } else {
        cleanedGroups.push({ matcher: '.*', hooks: [managedEntry] });
      }
    } else {
      const plainGroup = cleanedGroups.find((g) => g.matcher === undefined);
      if (plainGroup) {
        plainGroup.hooks.push(managedEntry);
      } else {
        cleanedGroups.push({ hooks: [managedEntry] });
      }
    }

    root.hooks[eventName] = cleanedGroups;
  }

  atomicJson(hooksPath, root);
  return {
    installed: true,
    hooksPath,
    reporterScriptPath: path.resolve(reporterScriptPath),
    events: HOOK_EVENTS,
  };
}

export function uninstallCodexHooks({ codexHome = defaultCodexHome() } = {}) {
  const resolvedCodexHome = path.resolve(codexHome);
  const hooksPath = path.join(resolvedCodexHome, 'hooks.json');
  if (!fs.existsSync(hooksPath)) {
    return { uninstalled: true, existed: false, removedFile: false, hooksPath };
  }

  const root = readHooksFile(hooksPath);
  const remainingEvents = {};
  for (const [eventName, groups] of Object.entries(root.hooks)) {
    if (!Array.isArray(groups)) continue;
    const cleaned = groups
      .map((group) => {
        if (!group || typeof group !== 'object') return null;
        const inner = Array.isArray(group.hooks) ? group.hooks.filter((h) => !isManagedHookEntry(h)) : [];
        return inner.length > 0 ? { ...group, hooks: inner } : null;
      })
      .filter(Boolean);
    if (cleaned.length > 0) {
      remainingEvents[eventName] = cleaned;
    }
  }

  if (Object.keys(remainingEvents).length === 0) {
    fs.rmSync(hooksPath, { force: true });
    return { uninstalled: true, existed: true, removedFile: true, hooksPath };
  }

  root.hooks = remainingEvents;
  atomicJson(hooksPath, root);
  return { uninstalled: true, existed: true, removedFile: false, hooksPath };
}

function parseCli(argv) {
  const opts = { action: 'doctor', codexHome: defaultCodexHome(), reporter: defaultReporterPath(), subagentHome: null };
  for (let i = 0; i < argv.length; i += 1) {
    const a = argv[i];
    if (a === '--install') opts.action = 'install';
    else if (a === '--uninstall') opts.action = 'uninstall';
    else if (a === '--doctor') opts.action = 'doctor';
    else if (a === '--codex-home' && argv[i + 1]) opts.codexHome = path.resolve(argv[++i]);
    else if (a === '--reporter' && argv[i + 1]) opts.reporter = path.resolve(argv[++i]);
    else if (a === '--subagent-home' && argv[i + 1]) opts.subagentHome = path.resolve(argv[++i]);
  }
  return opts;
}

export function runCli(argv = process.argv.slice(2)) {
  const opts = parseCli(argv);
  let res;
  if (opts.action === 'install') {
    res = installCodexHooks({
      codexHome: opts.codexHome,
      reporterScriptPath: opts.reporter,
      subagentHome: opts.subagentHome,
    });
  } else if (opts.action === 'uninstall') {
    res = uninstallCodexHooks({ codexHome: opts.codexHome });
  } else {
    res = inspectCodexHooks({ codexHome: opts.codexHome });
  }
  process.stdout.write(`${JSON.stringify(res, null, 2)}\n`);
  return res;
}

if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) {
  runCli();
}

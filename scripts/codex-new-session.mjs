import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import {execFile} from 'node:child_process';
import {promisify} from 'node:util';

const exec = promisify(execFile);
const projectIdPattern = /^[a-z0-9][a-z0-9_-]{0,127}$/i;

async function desktopState() {
  try {
    return JSON.parse(await fs.readFile(path.join(os.homedir(), '.codex', '.codex-global-state.json'), 'utf8'));
  } catch {
    throw Error('codex-project-list-unavailable');
  }
}

export async function listCodexCreationProjects() {
  const state = await desktopState();
  if (!state['local-projects'] || typeof state['local-projects'] !== 'object') throw Error('codex-project-list-unavailable');
  const desktopProjects = state['local-projects'];
  const serverIds = state['app-server-project-id-by-legacy-project-id-by-host'] ?? {};
  const expectedHost = `local:${path.join(os.homedir(), '.codex')}`.toLowerCase();
  const localServerIds = Object.entries(serverIds).find(([host]) => host.toLowerCase() === expectedHost)?.[1] ?? {};
  return Object.entries(desktopProjects).flatMap(([id, project]) => {
    if (!projectIdPattern.test(id) || project?.id !== id || typeof project.name !== 'string' || !project.name.trim()) return [];
    const roots = Array.isArray(project.rootPaths) ? project.rootPaths.filter(root => typeof root === 'string' && root.trim()) : [];
    if (!roots.length) return [];
    return [{id, name:project.name, roots, bindingProjectId:localServerIds[id] ?? id}];
  });
}

export async function openCodexComposer(projectId) {
  if (!projectIdPattern.test(projectId)) throw Error('native-project-not-found');
  return openCodexUri(`codex://new?projectId=${encodeURIComponent(projectId)}`);
}

export async function openCodexThread(threadId) {
  if (!/^[a-f0-9-]{36}$/i.test(threadId)) throw Error('invalid-session');
  return openCodexUri(`codex://threads/${threadId}`);
}

const REVIEWED_CODEX_APP_VERSIONS = new Set(['26.1111.9664.0', '26.1120.6357.0']);

async function openCodexUri(uri) {
  if (process.platform !== 'win32') throw Error('codex-protocol-unavailable');
  // Windows dispatches the OS deep link through the current user's package registration.
  const command = `
    $ErrorActionPreference = 'Stop'
    $base = 'HKCU:\\Software\\Classes\\Local Settings\\Software\\Microsoft\\Windows\\CurrentVersion\\AppModel\\Repository\\Packages'
    $registered = Get-ChildItem -LiteralPath $base | Where-Object PSChildName -Like 'OpenAI.Codex_*'
    $versions = @(foreach ($package in $registered) {
      $root = (Get-ItemProperty -LiteralPath $package.PSPath).PackageRootFolder
      if ($root) {
        $manifestPath = Join-Path $root 'AppxManifest.xml'
        if (Test-Path -LiteralPath $manifestPath) {
          [xml]$manifest = Get-Content -Raw -LiteralPath $manifestPath
          if ($manifest.SelectSingleNode('//*[local-name()="Protocol" and @Name="codex"]')) {
            $manifest.SelectSingleNode('//*[local-name()="Identity"]').Version
          }
        }
      }
    })
    if (!$versions.Count) { exit 3 }
    Start-Process -FilePath '${uri}' -WindowStyle Hidden -ErrorAction Stop
    $versions
  `;
  let version;
  try {
    const {stdout} = await exec('powershell.exe', ['-NoProfile', '-NonInteractive', '-EncodedCommand', Buffer.from(command, 'utf16le').toString('base64')],
      {windowsHide:true, timeout:10000});
    version = /^\d+(?:\.\d+){3}$/.test(stdout.trim()) ? stdout.trim() : null;
  } catch (error) {
    if (error.code === 3) throw Error('codex-protocol-unavailable');
    throw Error('codex-open-unconfirmed');
  }
  return {status:'launch-requested', nativeVersion:version,
    versionWarning:REVIEWED_CODEX_APP_VERSIONS.has(version) ? null : `Codex 桌面包 ${version ?? '版本未知'} 的项目链接尚未核对，请以桌面显示为准。`};
}

import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn, spawnSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { createSubagentStore } from './subagent-store.mjs';
import { createSubagentEngine } from './subagent-engine.mjs';
import { createSubagentMcpServer } from './subagent-mcp.mjs';
import {
  GLOBAL_SUBAGENT_SIGNALS_ROOT,
  resolveAllowedSignalPath,
  watchSubagentSignal,
  HEARTBEAT_FILENAME,
} from './subagent-watch.mjs';

function makeTempDir(t, prefix, onCleanup = null) {
  const dir = path.join(os.tmpdir(), `${prefix}-${randomUUID()}`);
  fs.mkdirSync(dir, { recursive: true });
  t.after(async () => {
    try { await onCleanup?.(); } catch {}
    fs.rmSync(dir, { recursive: true, force: true });
  });
  return dir;
}

test('subagent-mcp exposes 6 worker tools and completes full standalone lifecycle via InMemoryTransport', async (t) => {
  let store = null;
  let client = null;
  let server = null;
  const tempDir = makeTempDir(t, 'chc-sub-mcp', async () => {
    try { await client?.close(); } catch {}
    try { await server?.close(); } catch {}
    try { store?.close(); } catch {}
  });
  store = createSubagentStore({ rootDir: path.join(tempDir, 'subagent') });

  const workerId = randomUUID();
  const turns = [];
  const queue = [];
  const adapter = {
    async listSessions() {
      return { sessions: [{ sessionId: workerId, title: 'MCP Worker', roots: ['D:\\proj'], source: 'codex' }] };
    },
    async resolveSession(id) {
      return { sessionId: id, title: 'MCP Worker', projectId: 'p1', roots: ['D:\\proj'], connection: {} };
    },
    async openDesktop() {
      return { status: 'launch-requested' };
    },
    async enqueueMessage({ message }) {
      const qid = randomUUID();
      queue.push({ id: qid, message });
      turns.push({
        id: 'turn-mcp-1',
        status: 'completed',
        itemCount: 2,
        userMessages: [{ id: 'u1', text: message }],
        userText: message,
        assistantText: 'MCP-DONE',
      });
      return { queueId: qid };
    },
    async listTurnsPage() {
      return { data: [...turns].reverse(), nextCursor: null };
    },
    async listQueue() {
      return { data: queue, nextCursor: null };
    },
    inspectCapabilities() {
      return {
        canQueue: true,
        canReadStructuredHistory: true,
        canObserveLiveStatus: false,
        canInterruptNativeTurn: false,
        hooks: {
          Stop: { supported: true, configured: true, trusted: true, lastObservedAt: null },
        },
      };
    },
  };

  const engine = createSubagentEngine({
    rootDir: path.join(tempDir, 'subagent'),
    signalsDir: path.join(tempDir, 'signals'),
    store,
    adapter,
    autoSpawnReconciler: false,
  });
  server = createSubagentMcpServer(engine);
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  client = new Client({ name: 'test-client', version: '1.0.0' });
  await Promise.all([server.connect(serverTransport), client.connect(clientTransport)]);

  const list = await client.listTools();
  const names = list.tools.map((x) => x.name).sort();
  assert.deepEqual(names, [
    'codex_worker_control',
    'codex_worker_history',
    'codex_worker_inspect',
    'codex_worker_send',
    'codex_worker_session',
    'codex_worker_status',
  ]);
  for (const name of names) {
    assert.ok(`codex-subagent_csub_${name}`.length <= 64);
  }

  const ins = await client.callTool({ name: 'codex_worker_inspect', arguments: { workspacePath: 'D:\\proj' } });
  assert.equal(ins.structuredContent.mode, 'standalone');
  assert.equal(ins.structuredContent.console43187Required, false);

  await client.callTool({ name: 'codex_worker_session', arguments: { action: 'attach', workerId } });
  const sent = await client.callTool({
    name: 'codex_worker_send',
    arguments: { workerId, workspacePath: 'D:\\proj', instruction: 'Say MCP-DONE' },
  });
  const attemptId = sent.structuredContent.attemptId;
  const taskId = sent.structuredContent.taskId;

  const st = await client.callTool({ name: 'codex_worker_status', arguments: { attemptId } });
  assert.equal(st.structuredContent.attempt.state, 'result_available');
  assert.equal(st.structuredContent.attempt.formalReply, 'MCP-DONE');

  const hist = await client.callTool({ name: 'codex_worker_history', arguments: { workerId, count: 2 } });
  assert.equal(hist.structuredContent.turns.length, 1);

  const acc = await client.callTool({
    name: 'codex_worker_control',
    arguments: { action: 'accept', taskId, note: 'OK' },
  });
  assert.equal(acc.structuredContent.task.status, 'completed');

  // Detach supervision honesty check
  const detachRes = await client.callTool({
    name: 'codex_worker_control',
    arguments: { action: 'detach_supervision', taskId },
  });
  assert.equal(detachRes.structuredContent.nativeTurnInterrupted, false);
});

test('subagent-mcp supports Phase 2 accessMode, ownerSession guard, release_owner, history pagination & report slicing', async (t) => {
  let store = null;
  let client = null;
  let server = null;
  const tempDir = makeTempDir(t, 'chc-sub-mcp-p2', async () => {
    try { await client?.close(); } catch {}
    try { await server?.close(); } catch {}
    try { store?.close(); } catch {}
  });
  store = createSubagentStore({ rootDir: path.join(tempDir, 'subagent') });

  const workerId = randomUUID();
  const turns = [];
  const hugeReply = 'BIG-HEAD-' + 'Z'.repeat(15000) + '-BIG-TAIL';
  const adapter = {
    async listSessions() {
      return { sessions: [{ sessionId: workerId, title: 'P2 MCP Worker', roots: ['D:\\proj'], source: 'codex' }] };
    },
    async resolveSession(id) {
      return { sessionId: id, title: 'P2 MCP Worker', projectId: 'p1', roots: ['D:\\proj'], connection: {} };
    },
    async openDesktop() {
      return { status: 'launch-requested' };
    },
    async enqueueMessage({ message }) {
      const qid = randomUUID();
      turns.push({
        id: `turn-${turns.length + 1}`,
        status: 'completed',
        itemCount: 2,
        userMessages: [{ id: 'u1', text: message }],
        userText: message,
        assistantText: hugeReply,
      });
      return { queueId: qid };
    },
    async listTurnsPage(_tid, { cursor = null, limit = 10 } = {}) {
      const rev = [...turns].reverse();
      const offset = cursor ? Number(cursor) : 0;
      const slice = rev.slice(offset, offset + limit);
      return {
        data: slice,
        nextCursor: offset + slice.length < rev.length ? String(offset + slice.length) : null,
      };
    },
    async listQueue() {
      return { data: [], nextCursor: null };
    },
    inspectCapabilities() {
      return { canQueue: true, canReadStructuredHistory: true, canObserveLiveStatus: false, canInterruptNativeTurn: false, hooks: {} };
    },
  };

  const engine = createSubagentEngine({
    rootDir: path.join(tempDir, 'subagent'),
    signalsDir: path.join(tempDir, 'signals'),
    store,
    adapter,
    autoSpawnReconciler: false,
  });
  server = createSubagentMcpServer(engine);
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  client = new Client({ name: 'test-client-p2', version: '1.0.0' });
  await Promise.all([server.connect(serverTransport), client.connect(clientTransport)]);

  await client.callTool({
    name: 'codex_worker_session',
    arguments: { action: 'attach', workerId, ownerSession: 'agy-1' },
  });

  const sent = await client.callTool({
    name: 'codex_worker_send',
    arguments: {
      workerId,
      workspacePath: 'D:\\proj',
      accessMode: 'read_only',
      ownerSession: 'agy-1',
      instruction: 'Read only review',
    },
  });
  assert.equal(sent.structuredContent.accessMode, 'read_only');
  assert.equal(sent.structuredContent.ownerSession, 'agy-1');

  const st = await client.callTool({
    name: 'codex_worker_status',
    arguments: { attemptId: sent.structuredContent.attemptId, ownerSession: 'agy-1' },
  });
  assert.equal(st.structuredContent.attempt.formalReplyTruncated, true);

  // Wrong owner rejected with structured expectedOwner
  const badCtrl = await client.callTool({
    name: 'codex_worker_control',
    arguments: { action: 'accept', taskId: sent.structuredContent.taskId, ownerSession: 'agy-2' },
  });
  assert.equal(badCtrl.isError, true);
  assert.equal(badCtrl.structuredContent.error, 'task-owner-mismatch');
  assert.equal(badCtrl.structuredContent.expectedOwner, 'agy-1');

  // History default bounded vs fullText vs attemptId slice
  const hBounded = await client.callTool({
    name: 'codex_worker_history',
    arguments: { workerId, count: 1 },
  });
  assert.equal(hBounded.structuredContent.turns[0].truncated, true);

  const hFull = await client.callTool({
    name: 'codex_worker_history',
    arguments: { workerId, count: 1, fullText: true },
  });
  assert.equal(hFull.structuredContent.turns[0].assistantText, hugeReply);

  const hSlice = await client.callTool({
    name: 'codex_worker_history',
    arguments: { attemptId: sent.structuredContent.attemptId, section: 'formal_reply', charOffset: 0, charLimit: 200 },
  });
  assert.equal(hSlice.structuredContent.hasMore, true);
  assert.ok(hSlice.structuredContent.content.startsWith('BIG-HEAD-'));

  await client.callTool({
    name: 'codex_worker_control',
    arguments: { action: 'accept', taskId: sent.structuredContent.taskId, ownerSession: 'agy-1' },
  });
  const rel = await client.callTool({
    name: 'codex_worker_control',
    arguments: { action: 'release_owner', workerId, ownerSession: 'agy-1' },
  });
  assert.equal(rel.structuredContent.worker.ownerSession, null);
});

test('subagent-watch wakes on seq advance, detects stale reconciler heartbeat, and rejects traversal', async (t) => {
  const sigRoot = makeTempDir(t, 'chc-sub-watch');
  const attemptId = randomUUID();
  const sigPath = path.join(sigRoot, `${attemptId}.json`);
  const hbPath = path.join(sigRoot, HEARTBEAT_FILENAME);

  assert.throws(() => resolveAllowedSignalPath(path.join(sigRoot, 'nested', `${attemptId}.json`), sigRoot), /outside-allowed-dir/);
  assert.throws(() => resolveAllowedSignalPath(path.join(sigRoot, 'not-uuid.json'), sigRoot), /outside-allowed-dir/);

  // Wakeup via real child process against GLOBAL_SUBAGENT_SIGNALS_ROOT
  fs.mkdirSync(GLOBAL_SUBAGENT_SIGNALS_ROOT, { recursive: true });
  const globalAttemptId = randomUUID();
  const globalSigPath = path.join(GLOBAL_SUBAGENT_SIGNALS_ROOT, `${globalAttemptId}.json`);
  t.after(() => fs.rmSync(globalSigPath, { force: true }));
  fs.writeFileSync(globalSigPath, JSON.stringify({ seq: 1, status: 'queued' }));

  const child = spawn(
    process.execPath,
    [
      fileURLToPath(new URL('./subagent-watch.mjs', import.meta.url)),
      '--signal',
      globalSigPath,
      '--after-seq',
      '1',
      '--poll-ms',
      '50',
      '--stale-seconds',
      '60',
      '--timeout-seconds',
      '10',
    ],
    { stdio: ['ignore', 'pipe', 'pipe'] },
  );
  let out = '';
  let errOut = '';
  child.stdout.on('data', (d) => { out += d.toString('utf8'); });
  child.stderr.on('data', (d) => { errOut += d.toString('utf8'); });
  setTimeout(() => {
    fs.writeFileSync(globalSigPath, JSON.stringify({ seq: 2, status: 'result_available', attemptId: globalAttemptId }));
  }, 150);
  const code = await new Promise((resolve) => child.on('close', resolve));
  assert.equal(code, 0, `watch stderr: ${errOut}`);
  const parsed = JSON.parse(out);
  assert.equal(parsed.seq, 2);
  assert.equal(parsed.status, 'result_available');

  // Stale heartbeat detection (A6)
  let fakeNow = Date.now();
  fs.writeFileSync(sigPath, JSON.stringify({ seq: 1, status: 'queued' }));
  fs.writeFileSync(hbPath, JSON.stringify({ updatedAt: new Date(fakeNow - 60000).toISOString() }));
  setTimeout(() => { fakeNow += 3000; }, 80);
  const staleRes = await watchSubagentSignal({
    signalPath: sigPath,
    afterSeq: 1,
    pollMs: 50,
    staleSeconds: 10,
    timeoutSeconds: 10,
    signalsRoot: sigRoot,
    now: () => fakeNow,
  });
  assert.equal(staleRes.status, 'reconciler_stale');
});

function extractLastJsonLine(stdout) {
  return String(stdout ?? '')
    .trim()
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter((line) => line.startsWith('{'))
    .at(-1);
}

function writePackageFixture(packageRoot) {
  const scriptsDir = path.join(packageRoot, 'scripts');
  fs.mkdirSync(path.join(packageRoot, 'skills', 'codex-subagent'), { recursive: true });
  fs.mkdirSync(scriptsDir, { recursive: true });
  fs.copyFileSync(
    fileURLToPath(new URL('./install-subagent-plugin.ps1', import.meta.url)),
    path.join(scriptsDir, 'install-subagent-plugin.ps1'),
  );
  fs.writeFileSync(
    path.join(packageRoot, 'package.json'),
    JSON.stringify({ name: 'codex-subagent', version: '0.0.0-test', private: true, type: 'module' }, null, 2) + '\n',
  );
  fs.writeFileSync(
    path.join(packageRoot, 'package-lock.json'),
    JSON.stringify({
      name: 'codex-subagent',
      version: '0.0.0-test',
      lockfileVersion: 3,
      requires: true,
      packages: { '': { name: 'codex-subagent', version: '0.0.0-test' } },
    }, null, 2) + '\n',
  );
  fs.writeFileSync(path.join(packageRoot, 'VERSION'), '0.0.0-test\n');
  fs.writeFileSync(path.join(packageRoot, 'LICENSE'), 'Fixture license\n');
  fs.writeFileSync(path.join(packageRoot, 'plugin.json'), JSON.stringify({ name: 'codex-subagent' }) + '\n');
  fs.writeFileSync(path.join(packageRoot, 'skills', 'codex-subagent', 'SKILL.md'), '# Fixture\n');
  fs.writeFileSync(path.join(packageRoot, '.npmrc'), 'ignore-scripts=true\n');
  fs.mkdirSync(path.join(packageRoot, '.git'));
  fs.writeFileSync(path.join(packageRoot, '.git', 'config'), '[core]\n');
  fs.writeFileSync(path.join(packageRoot, 'unrelated-source.txt'), 'do not install\n');
  for (const name of [
    'atomic-json.mjs',
    'codex-create-thread.mjs',
    'codex-fork-context.mjs',
    'codex-new-session.mjs',
    'native-sessions-index.mjs',
    'project-identity.mjs',
    'subagent-codex-adapter.mjs',
    'subagent-engine.mjs',
    'subagent-mcp.mjs',
    'subagent-reconciler.mjs',
    'subagent-store.mjs',
    'subagent-watch.mjs',
    'codex-hook-reporter.mjs',
    'install-codex-hooks.mjs',
  ]) {
    fs.writeFileSync(path.join(scriptsDir, name), '// fixture\n');
  }
}

test('install-subagent-plugin.ps1 is standalone, idempotent, and preserves unrelated target files', (t) => {
  const tempDir = makeTempDir(t, 'chc-sub-inst');
  const packageRoot = path.join(tempDir, 'package', 'codex-subagent');
  const targetDir = path.join(tempDir, 'isolated', 'codex-subagent');
  writePackageFixture(packageRoot);
  const psScript = path.join(packageRoot, 'scripts', 'install-subagent-plugin.ps1');
  fs.mkdirSync(targetDir, { recursive: true });
  fs.writeFileSync(path.join(targetDir, 'user-notes.txt'), 'keep me\n');
  fs.writeFileSync(path.join(targetDir, 'custom-script.ps1'), '# keep me too\n');
  const legacyMcpScript = path.join(tempDir, 'legacy-source', 'scripts', 'subagent-mcp.mjs');
  fs.mkdirSync(path.join(targetDir, 'skills', 'codex-subagent'), { recursive: true });
  fs.mkdirSync(path.join(targetDir, 'scripts'), { recursive: true });
  fs.writeFileSync(
    path.join(targetDir, 'plugin.json'),
    JSON.stringify({ name: 'codex-subagent', version: '1.17.0' }) + '\n',
  );
  fs.writeFileSync(path.join(targetDir, 'skills', 'codex-subagent', 'SKILL.md'), '# Legacy skill\n');
  fs.writeFileSync(path.join(targetDir, 'scripts', 'subagent-watch.mjs'), '// legacy watch\n');
  fs.writeFileSync(path.join(targetDir, 'scripts', 'codex-hook-reporter.mjs'), '// legacy reporter\n');
  fs.writeFileSync(
    path.join(targetDir, 'mcp_config.json'),
    JSON.stringify({
      mcpServers: {
        csub: {
          command: 'node',
          args: [legacyMcpScript],
          env: {
            CODEX_SUBAGENT_WATCH_SCRIPT: path.join(targetDir, 'scripts', 'subagent-watch.mjs'),
          },
        },
      },
    }, null, 2) + '\n',
  );

  const shimDir = path.join(tempDir, 'npm-shim');
  const npmLogPath = path.join(tempDir, 'npm-args.txt');
  fs.mkdirSync(shimDir, { recursive: true });
  fs.writeFileSync(
    path.join(shimDir, 'npm.cmd'),
    [
      '@echo off',
      '>"%CODEX_TEST_NPM_LOG%" echo %*',
      'if not exist node_modules mkdir node_modules',
      'exit /b 0',
      '',
    ].join('\r\n'),
  );
  const installEnv = {
    ...process.env,
    PATH: `${shimDir}${path.delimiter}${process.env.PATH}`,
    CODEX_TEST_NPM_LOG: npmLogPath,
  };

  const install = (destination = targetDir) => spawnSync(
    'pwsh.exe',
    ['-NoProfile', '-File', psScript, '-TargetDir', destination],
    { encoding: 'utf8', env: installEnv },
  );
  const refusedSelfUninstall = spawnSync(
    'pwsh.exe',
    ['-NoProfile', '-File', psScript, '-TargetDir', packageRoot, '-Uninstall'],
    { encoding: 'utf8', env: installEnv },
  );
  assert.notEqual(refusedSelfUninstall.status, 0);
  assert.match(refusedSelfUninstall.stderr, /Refusing to uninstall unmarked directory/);
  assert.equal(fs.existsSync(path.join(packageRoot, 'plugin.json')), true);

  const resInstall = install();
  assert.equal(resInstall.status, 0, resInstall.stderr);
  const installJsonLine = extractLastJsonLine(resInstall.stdout);
  assert.ok(installJsonLine, `expected JSON line in stdout: ${resInstall.stdout} | stderr: ${resInstall.stderr}`);
  const parsed = JSON.parse(installJsonLine);
  assert.equal(parsed.installed, true);
  assert.equal(parsed.upgraded, true);
  assert.equal(parsed.usedLockfile, true);
  assert.equal(parsed.version, '0.0.0-test');
  assert.match(fs.readFileSync(npmLogPath, 'utf8'), /ci --omit=dev --no-audit --no-fund --ignore-scripts/);
  assert.equal(fs.existsSync(path.join(targetDir, 'plugin.json')), true);
  assert.equal(fs.existsSync(path.join(targetDir, 'mcp_config.json')), true);
  assert.equal(fs.existsSync(path.join(targetDir, 'package-lock.json')), true);
  assert.equal(fs.readFileSync(path.join(targetDir, 'VERSION'), 'utf8'), '0.0.0-test\n');
  assert.equal(fs.readFileSync(path.join(targetDir, 'LICENSE'), 'utf8'), 'Fixture license\n');
  assert.equal(fs.existsSync(path.join(targetDir, 'skills', 'codex-subagent', 'SKILL.md')), true);
  assert.equal(fs.existsSync(path.join(targetDir, 'scripts', 'subagent-watch.mjs')), true);
  assert.equal(fs.existsSync(path.join(targetDir, 'scripts', 'codex-hook-reporter.mjs')), true);
  assert.equal(fs.existsSync(path.join(targetDir, '.git')), false);
  assert.equal(fs.existsSync(path.join(targetDir, 'unrelated-source.txt')), false);
  assert.equal(fs.existsSync(legacyMcpScript), false);
  assert.equal(fs.readFileSync(path.join(targetDir, 'user-notes.txt'), 'utf8'), 'keep me\n');

  const mcpConfig = JSON.parse(fs.readFileSync(path.join(targetDir, 'mcp_config.json'), 'utf8'));
  const mcpEntry = mcpConfig.mcpServers.csub.args[0];
  assert.equal(path.resolve(mcpEntry), path.join(targetDir, 'scripts', 'subagent-mcp.mjs'));
  assert.equal(mcpEntry.includes(process.cwd()), false);

  const resUpgrade = install();
  assert.equal(resUpgrade.status, 0, resUpgrade.stderr);
  assert.equal(fs.readFileSync(path.join(targetDir, 'custom-script.ps1'), 'utf8'), '# keep me too\n');

  const resUninstall = spawnSync(
    'pwsh.exe',
    ['-NoProfile', '-File', path.join(targetDir, 'scripts', 'install-subagent-plugin.ps1'), '-TargetDir', targetDir, '-Uninstall'],
    { encoding: 'utf8', env: installEnv },
  );
  assert.equal(resUninstall.status, 0, resUninstall.stderr);
  const uninstallJsonLine = extractLastJsonLine(resUninstall.stdout);
  assert.ok(uninstallJsonLine, `expected JSON line in stdout: ${resUninstall.stdout} | stderr: ${resUninstall.stderr}`);
  const parsedUninstall = JSON.parse(uninstallJsonLine);
  assert.equal(parsedUninstall.uninstalled, true);
  assert.equal(parsedUninstall.existed, true);
  assert.equal(fs.existsSync(path.join(targetDir, 'plugin.json')), false);
  assert.equal(fs.existsSync(path.join(targetDir, 'scripts', 'subagent-mcp.mjs')), false);
  assert.equal(fs.readFileSync(path.join(targetDir, 'user-notes.txt'), 'utf8'), 'keep me\n');
  assert.equal(fs.readFileSync(path.join(targetDir, 'custom-script.ps1'), 'utf8'), '# keep me too\n');

  const cleanTarget = path.join(tempDir, 'clean', 'codex-subagent');
  const cleanInstall = install(cleanTarget);
  assert.equal(cleanInstall.status, 0, cleanInstall.stderr);
  const cleanUninstall = spawnSync(
    'pwsh.exe',
    ['-NoProfile', '-File', path.join(cleanTarget, 'scripts', 'install-subagent-plugin.ps1'), '-TargetDir', cleanTarget, '-Uninstall'],
    { encoding: 'utf8', env: installEnv },
  );
  assert.equal(cleanUninstall.status, 0, cleanUninstall.stderr);
  assert.equal(fs.existsSync(cleanTarget), false);
});

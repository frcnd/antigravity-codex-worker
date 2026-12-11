import {execFile, spawn} from 'node:child_process';
import {once} from 'node:events';
import {createInterface} from 'node:readline';
import {setTimeout as delay} from 'node:timers/promises';
import {promisify} from 'node:util';
import {listCodexCreationProjects} from './codex-new-session.mjs';

const exec = promisify(execFile);
const uuid = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i;
const forkTurnPageSize = 100;
const forkTurnPageLimit = 100;
const forkLabelLength = 120;
const cliLookup = String.raw`
$ErrorActionPreference = 'Stop'
$base = 'HKCU:\Software\Classes\Local Settings\Software\Microsoft\Windows\CurrentVersion\AppModel\Repository\Packages'
$packages = @(Get-ChildItem -LiteralPath $base | Where-Object PSChildName -Like 'OpenAI.Codex_*')
if ($packages.Count -ne 1) { exit 3 }
$root = (Get-ItemProperty -LiteralPath $packages[0].PSPath).PackageRootFolder
$cli = Join-Path $root 'app\resources\codex.exe'
if (!(Test-Path -LiteralPath $cli -PathType Leaf)) { exit 3 }
[Console]::OutputEncoding = [Text.UTF8Encoding]::new($false)
$cli
`;

export async function withServer(cwd, fn) {
  let cli;
  try {
    const {stdout} = await exec('powershell.exe',['-NoProfile','-NonInteractive','-EncodedCommand',
      Buffer.from(cliLookup,'utf16le').toString('base64')],{windowsHide:true,timeout:8000});
    cli = stdout.trim();
  } catch {
    throw Error('codex-desktop-cli-unavailable');
  }
  const child = spawn(cli,['app-server','--listen','stdio://'],{cwd,windowsHide:true,stdio:['pipe','pipe','ignore']});
  const closed = once(child,'close').catch(() => {});
  const lines = createInterface({input:child.stdout});
  const requests = new Map(), turns = new Map(), eventListeners = new Set();
  let sequence = 0, interactiveRequest = false;
  const failPending = () => {
    for (const request of requests.values()) request.reject(Error('codex-app-server-disconnected'));
    requests.clear();
  };
  child.once('error', failPending);
  child.once('close', failPending);
  child.stdin.on('error', failPending);
  function write(message) { child.stdin.write(JSON.stringify(message)+'\n'); }
  function subscribe(listener) {
    eventListeners.add(listener);
    return () => eventListeners.delete(listener);
  }
  lines.on('line',line => {
    let event;
    try { event = JSON.parse(line); } catch { return; }
    if (event.method === 'turn/completed') {
      const turn = event.params?.turn;
      if (turn?.id) turns.set(turn.id, {
        status:turn.status, error:turn.error?.codexErrorInfo === 'modelNotFound' ? 'model-not-found' : null,
      });
    }
    for (const listener of eventListeners) {
      try { listener(event); } catch {}
    }
    if (event.method && event.id !== undefined) {
      interactiveRequest = true;
      write({id:event.id,error:{code:-32601,message:'This client does not grant interactive approvals'}});
      return;
    }
    const request = requests.get(event.id);
    if (!request) return;
    requests.delete(event.id);
    if (event.error) request.reject(Error(request.errorCode)); else request.resolve(event.result);
  });
  async function rpc(method, params, errorCode) {
    const id = ++sequence;
    let timer;
    try {
      return await new Promise((resolve,reject) => {
        requests.set(id,{resolve,reject,errorCode});
        timer = setTimeout(() => reject(Error(errorCode)),15000);
        write({id,method,params});
      });
    } finally {
      clearTimeout(timer);
      requests.delete(id);
    }
  }
  async function firstTurnStatus(id) {
    const until = Date.now()+600000;
    while (Date.now()<until && !turns.has(id) && child.exitCode===null && !interactiveRequest) await delay(350);
    return turns.get(id) ?? {status:interactiveRequest ? 'interactive-request' : 'unconfirmed'};
  }
  try {
    await rpc('initialize',{clientInfo:{name:'codex_subagent',title:'Codex Subagent',version:'1.0.0'},
      capabilities:{experimentalApi:true}},'codex-app-server-unavailable');
    write({method:'initialized'});
    return await fn(rpc,firstTurnStatus,subscribe);
  } finally {
    child.stdin.end();
    const timer = setTimeout(() => child.kill(),5000);
    await closed;
    clearTimeout(timer);
    lines.close();
  }
}

export function withCodexReadServer(fn) {
  return withServer(undefined, fn);
}

export async function readCodexCreationCatalog() {
  const projects = (await listCodexCreationProjects()).filter(p => p.bindingProjectId !== p.id);
  const models = await withServer(undefined, async rpc => {
    const response = await rpc('model/list',{includeHidden:false,limit:100},'codex-model-list-unavailable');
    if (!Array.isArray(response?.data)) throw Error('codex-model-list-unavailable');
    return response.data.filter(m => typeof m.model === 'string' && typeof m.displayName === 'string')
      .map(m => ({id:m.model,name:m.displayName,isDefault:m.isDefault===true}));
  });
  return {projects,models,defaultModelId:null};
}

export async function startCodexThread({project,modelId,prompt,onIdentify}) {
  let sessionId, actualModel, firstTurnStatus, firstTurnError, actualProjectId;
  let starting = false;
  try {
    await withServer(project.roots[0], async (rpc, waitForTurn) => {
      const {project:confirmed} = await rpc('project/read',{projectId:project.bindingProjectId},'codex-project-unverified');
      if (confirmed?.id !== project.bindingProjectId || confirmed.name !== project.name) throw Error('codex-project-unverified');
      starting = true;
      const result = await rpc('thread/start',{projectId:confirmed.id,cwd:project.roots[0],model:modelId,ephemeral:false,
        allowProviderModelFallback:false},'codex-creation-unconfirmed');
      sessionId = result?.thread?.id;
      actualModel = result?.model;
      actualProjectId = result?.thread?.projectId;
      if (!/^[a-f0-9-]{36}$/i.test(sessionId ?? '')) throw Error('codex-creation-unconfirmed');
      if (actualProjectId !== confirmed.id || actualModel !== modelId) return;
      onIdentify({sessionId,actualModel});
      firstTurnStatus = 'unconfirmed';
      const {turn} = await rpc('turn/start',{threadId:sessionId,input:[{type:'text',text:prompt,text_elements:[]}]},
        'codex-first-turn-unconfirmed');
      if (turn?.id) {
        onIdentify({sessionId,actualModel,firstTurnId:turn.id});
        const outcome = await waitForTurn(turn.id);
        firstTurnStatus = outcome.status;
        firstTurnError = outcome.error;
      }
    });
  } catch (error) {
    if (!starting) throw Object.assign(error,{notSubmitted:true});
    if (!sessionId) throw error;
    if (!firstTurnStatus) return {sessionId,actualModel,firstTurnStatus:'unconfirmed'};
  }
  if (actualProjectId !== project.bindingProjectId) return {sessionId,actualProjectId,identityMismatch:true};
  if (actualModel !== modelId) return {sessionId,actualModel,modelMismatch:true};
  return {sessionId,actualModel,firstTurnStatus,firstTurnError};
}

function requireForkId(value, errorCode) {
  if (typeof value !== 'string' || !uuid.test(value)) throw Error(errorCode);
  return value;
}

function forkLabel(turn) {
  const message = (Array.isArray(turn?.items) ? turn.items : []).find(item => item?.type === 'userMessage');
  const text = (Array.isArray(message?.content) ? message.content : [])
    .filter(item => item?.type === 'text' && typeof item.text === 'string')
    .map(item => item.text)
    .join('\n')
    .replace(/\s+/gu, ' ')
    .trim();
  if (!text) return `已完成轮次 ${String(turn?.id ?? '').slice(0, 8)}`;
  const chars = Array.from(text);
  return chars.length > forkLabelLength
    ? `${chars.slice(0, forkLabelLength - 1).join('')}…`
    : text;
}

async function readForkParent(rpc, parentId, expectedProjectId) {
  const response = await rpc('thread/read', {threadId:parentId,includeTurns:false}, 'codex-fork-parent-unreadable');
  const thread = response?.thread;
  if (!thread || thread.id !== parentId) throw Error('codex-fork-parent-unreadable');
  if (typeof thread.projectId !== 'string' || !thread.projectId) throw Error('codex-fork-project-unavailable');
  if (expectedProjectId !== undefined && thread.projectId !== expectedProjectId) throw Error('codex-fork-project-mismatch');
  return thread;
}

async function eachForkTurnPage(rpc, parentId, visit, errorCode = 'codex-fork-turns-unreadable') {
  const seenCursors = new Set();
  let cursor = null;
  for (let page = 0; page < forkTurnPageLimit; page += 1) {
    const response = await rpc('thread/turns/list', {
      threadId:parentId,cursor,limit:forkTurnPageSize,sortDirection:'desc',itemsView:'summary',
    }, errorCode);
    if (!Array.isArray(response?.data)) throw Error(errorCode);
    if (await visit(response.data) === true) return;
    const next = response.nextCursor;
    if (next === null || next === undefined) return;
    if (typeof next !== 'string' || seenCursors.has(next)) throw Error(errorCode);
    seenCursors.add(next);
    cursor = next;
  }
  throw Error(errorCode);
}

async function completedForkTurns(rpc, parentId) {
  const turns = [];
  const seenTurns = new Set();
  await eachForkTurnPage(rpc, parentId, page => {
    for (const turn of page) {
      if (turn?.status !== 'completed' || typeof turn.id !== 'string' || !turn.id || seenTurns.has(turn.id)) continue;
      seenTurns.add(turn.id);
      turns.push({id:turn.id,label:forkLabel(turn)});
    }
  });
  return turns;
}

async function assertCompletedForkTurn(rpc, parentId, lastTurnId) {
  let found = null;
  await eachForkTurnPage(rpc, parentId, page => {
    const turn = page.find(candidate => candidate?.id === lastTurnId);
    if (!turn) return false;
    found = turn;
    return true;
  });
  if (!found) throw Error('codex-fork-turn-not-found');
  if (found.status !== 'completed') throw Error('codex-fork-turn-incomplete');
  return found;
}

async function forkBoundaryMatches(rpc, childId, lastTurnId) {
  const response = await rpc('thread/turns/list', {
    threadId:childId,cursor:null,limit:1,sortDirection:'desc',itemsView:'summary',
  }, 'codex-fork-boundary-unreadable');
  if (!Array.isArray(response?.data)) throw Error('codex-fork-boundary-unreadable');
  return response.data[0]?.id === lastTurnId && response.data[0]?.status === 'completed';
}

function verifyForkThread(thread, sessionId, parentId, projectId) {
  return Boolean(thread
    && thread.id === sessionId
    && thread.ephemeral === false
    && thread.forkedFromId === parentId
    && thread.projectId === projectId);
}

async function previewCodexForkWith(server, {parentId}) {
  requireForkId(parentId, 'codex-fork-parent-invalid');
  return server(undefined, async rpc => {
    const parent = await readForkParent(rpc, parentId);
    return {turns:await completedForkTurns(rpc, parentId),projectId:parent.projectId};
  });
}

export function previewCodexFork(input) {
  return previewCodexForkWith(withServer, input);
}

async function forkCodexThreadWith(server, {parentId,lastTurnId,projectId,onIdentify,beforeSubmit}) {
  requireForkId(parentId, 'codex-fork-parent-invalid');
  requireForkId(lastTurnId, 'codex-fork-turn-invalid');
  if (typeof projectId !== 'string' || !projectId) throw Error('codex-fork-project-invalid');
  let starting = false;
  try {
    return await server(undefined, async rpc => {
      const parent = await readForkParent(rpc, parentId, projectId);
      if (parent.ephemeral !== false) throw Error('codex-fork-parent-not-persisted');
      if (typeof parent.cwd !== 'string' || !parent.cwd) throw Error('codex-fork-parent-cwd-unavailable');
      await assertCompletedForkTurn(rpc, parentId, lastTurnId);
      beforeSubmit?.();
      starting = true;
      const response = await rpc('thread/fork', {
        threadId:parentId,lastTurnId,cwd:parent.cwd,ephemeral:false,excludeTurns:true,deferGoalContinuation:true,
        ...(parent.model ? {model:parent.model} : {}),
        ...(parent.modelProvider ? {modelProvider:parent.modelProvider} : {}),
      }, 'codex-fork-unconfirmed');
      const thread = response?.thread;
      requireForkId(thread?.id, 'codex-fork-unconfirmed');
      const identity = {
        sessionId:thread.id,
        actualModel:typeof response?.model === 'string' ? response.model : thread.model,
        projectId:thread.projectId,
        parentId:thread.forkedFromId,
      };
      if ((parent.model && identity.actualModel !== parent.model)
          || (parent.modelProvider && thread.modelProvider !== parent.modelProvider)) {
        return {...identity,receiptMismatch:true};
      }
      onIdentify?.(identity);
      return identity;
    });
  } catch (error) {
    if (!starting) throw Object.assign(error, {notSubmitted:true});
    throw error;
  }
}

export function forkCodexThread(input) {
  return forkCodexThreadWith(withServer, input);
}

async function checkCodexForkWith(server, {sessionId,parentId,lastTurnId,projectId,expectedModel}) {
  requireForkId(sessionId, 'codex-fork-session-invalid');
  requireForkId(parentId, 'codex-fork-parent-invalid');
  requireForkId(lastTurnId, 'codex-fork-turn-invalid');
  if (typeof projectId !== 'string' || !projectId) throw Error('codex-fork-project-invalid');
  return server(undefined, async rpc => {
    const response = await rpc('thread/read', {threadId:sessionId,includeTurns:false}, 'codex-fork-unreadable');
    const thread = response?.thread;
    if (!thread || thread.id !== sessionId) throw Error('codex-fork-unreadable');
    if (!verifyForkThread(thread, sessionId, parentId, projectId)) return false;
    if (expectedModel && thread.model !== expectedModel) return false;
    return forkBoundaryMatches(rpc, sessionId, lastTurnId);
  });
}

export function checkCodexFork(input) {
  return checkCodexForkWith(withServer, input);
}

export const _test = Object.freeze({
  forkLabel,
  previewCodexForkWith,
  forkCodexThreadWith,
  checkCodexForkWith,
  completedForkTurns,
  assertCompletedForkTurn,
  verifyForkThread,
});


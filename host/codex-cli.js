/**
 * Native local Codex CLI (`codex`) route for ORAC.
 *
 * Speaks Codex's native JSON-RPC 2.0 `codex app-server --stdio` protocol:
 * - Zero external dependencies; works with local `codex` installation (ChatGPT or API key auth).
 * - Live model & reasoning-effort discovery via `model/list` with atomic disk caching.
 * - One persistent `codex app-server --stdio` child per active DSH session, idle-released
 *   after 5 min, resumed cross-process via `thread/resume` (never silently creates a new
 *   thread on resume failure).
 * - Single-shot DSH approval on `item/commandExecution/requestApproval` and
 *   `item/fileChange/requestApproval`, native `item/tool/requestUserInput` bridging,
 *   structured tool cards + diff previews, streaming text + reasoning, mode & model switching.
 */

import manifest from '../package.json' with { type: 'json' };
import { spawn } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { mkdir, readdir, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

import { findExecutable, saveJsonAtomic, terminateChild } from './cli-utils.js';
import { codexHistory } from './history.js';
import { clampEffort } from './antigravity.js';
import { localQuota } from './quota.js';
import { unifiedDiff } from './diff.js';
import { CODEX_CLI, createAgentAdapter, registerPicker } from './route.js';

const DEFAULT = 'codex-cli-default';
const NAME = 'Codex CLI';
const CACHE_MS = 15 * 60_000;
const IDLE_MS = 5 * 60_000;
const MAX_BUFFER_BYTES = 32 * 1024 * 1024;
const VALID_MODES = ['default', 'plan', 'accept-edits', 'auto'];
const EFFORT_LABELS = { minimal: 'Minimal', low: 'Low', medium: 'Medium', high: 'High', xhigh: 'XHigh', max: 'Max' };
const validId = id => typeof id === 'string' && /^[a-zA-Z0-9][a-zA-Z0-9._:/-]{0,199}$/u.test(id);
const missingMsg = '未找到 Codex CLI，请安装 codex 或设置 codexCliCommand。';

export function findCodexCli(configured) {
  return findExecutable(
    configured,
    process.platform === 'win32' ? ['codex.cmd', 'codex.exe', 'codex'] : ['codex'],
    { includeNvm: true },
  );
}

function buildEnv(command) {
  const env = { ...process.env };
  if (typeof command === 'string' && path.isAbsolute(command)) {
    const binDir = path.dirname(command);
    const currentPath = env.PATH ?? '';
    const segments = currentPath.split(path.delimiter).filter(Boolean);
    if (!segments.includes(binDir)) {
      env.PATH = currentPath ? binDir + path.delimiter + currentPath : binDir;
    }
  }
  return env;
}

function modePolicies(mode) {
  if (mode === 'plan') {
    return { approvalPolicy: 'on-request', sandbox: 'read-only', sandboxPolicy: { type: 'readOnly' } };
  }
  if (mode === 'accept-edits') {
    return { approvalPolicy: 'untrusted', sandbox: 'workspace-write', sandboxPolicy: { type: 'workspaceWrite' } };
  }
  if (mode === 'auto') {
    return { approvalPolicy: 'never', sandbox: 'workspace-write', sandboxPolicy: { type: 'workspaceWrite' } };
  }
  return { approvalPolicy: 'on-request', sandbox: 'workspace-write', sandboxPolicy: { type: 'workspaceWrite' } };
}

function failure(error) {
  const text = [error?.message, error?.stderr].filter(Boolean).join('\n');
  if (/not logged in|please (?:sign|log) in|authentication|unauthorized|chatgpt.*login|openai_api_key|requires.*auth/i.test(text)) {
    return new Error('Codex CLI 需要登录，请在终端运行 codex login 后重试。');
  }
  if (/no rollout found|not found for thread|thread\b[^\n]*not found|unknown thread|failed to resume/i.test(text)) {
    return new Error('Codex CLI 无法恢复原会话，请从 ORAC 新建会话。');
  }
  if (error?.code === 'ENOENT') return new Error(missingMsg);
  return error instanceof Error ? error : new Error(String(error));
}

function formatCommand(cmd) {
  if (typeof cmd === 'string') return cmd.trim() || undefined;
  if (Array.isArray(cmd)) {
    const joined = cmd.map(part => String(part ?? '')).filter(Boolean).join(' ').trim();
    return joined || undefined;
  }
  return undefined;
}

function extractChanges(raw) {
  const list = Array.isArray(raw)
    ? raw
    : (raw && typeof raw === 'object'
      ? Object.entries(raw).map(([filePath, detail]) => ({
        path: filePath,
        ...(detail && typeof detail === 'object' ? detail : {}),
      }))
      : []);
  let path;
  let added = 0;
  let removed = 0;
  let truncated = false;
  const diffs = [];
  const files = [];
  for (const item of list) {
    if (!item || typeof item !== 'object') continue;
    if (typeof item.path === 'string' && item.path) path ??= item.path;
    const kind = item.kind?.type ?? item.kind ?? item.type;
    const diff = item.diff ?? item.unified_diff ?? item.content;
    if (typeof diff !== 'string' || !diff) continue;
    // Codex sends complete file contents for adds/deletes and a unified
    // patch for updates. Count before truncating the multi-file preview.
    const prevAdd = added, prevDel = removed;
    const hasHunks = /^@@ /mu.test(diff);
    if (!hasHunks && (kind === 'add' || kind === 'delete')) {
      const patch = kind === 'add'
        ? unifiedDiff(null, diff, { path: item.path })
        : unifiedDiff(diff, null, { path: item.path });
      added += patch.added;
      removed += patch.removed;
      truncated ||= patch.truncated;
      files.push({ path: item.path, added: patch.added, removed: patch.removed });
      diffs.push(patch.text);
      continue;
    }
    let inHunk = false;
    for (const line of diff.split('\n')) {
      if (line.startsWith('@@ ')) { inHunk = true; continue; }
      if (line.startsWith('diff --git ')) { inHunk = false; continue; }
      if (!inHunk && (hasHunks || /^(?:\+\+\+|---)(?:\s|$)/u.test(line))) continue;
      if (line.startsWith('+')) added++;
      if (line.startsWith('-')) removed++;
    }
    files.push({ path: item.path, added: added - prevAdd, removed: removed - prevDel });
    diffs.push((item.path ? `--- ${item.path}\n` : '') + diff);
  }
  if (!diffs.length) return { path };
  const text = diffs.join('\n');
  return { path, diff: { path: path || '', ...(files.length > 1 && { files }), text: text.slice(0, 20_000), added, removed, truncated: truncated || text.length > 20_000 } };
}

function extractToolText(value) {
  if (typeof value === 'string') return value.trim() || undefined;
  if (value && typeof value === 'object') {
    if (typeof value.aggregatedOutput === 'string' && value.aggregatedOutput.trim()) return value.aggregatedOutput.trim();
    if (typeof value.stdout === 'string' && value.stdout.trim()) return value.stdout.trim();
    if (typeof value.output === 'string' && value.output.trim()) return value.output.trim();
    try { return JSON.stringify(value).slice(0, 8000); } catch { return undefined; }
  }
  return undefined;
}

export function normalizeCodexCliModels(rawList) {
  if (!Array.isArray(rawList)) return [];
  const out = [];
  const seen = new Set();
  for (const item of rawList) {
    if (!item || typeof item !== 'object' || item.hidden === true) continue;
    const id = typeof item.id === 'string' && item.id ? item.id : item.model;
    if (!id || !validId(id) || seen.has(id)) continue;
    seen.add(id);
    const rawEfforts = Array.isArray(item.supportedReasoningEfforts)
      ? item.supportedReasoningEfforts
      : (Array.isArray(item.efforts) ? item.efforts : []);
    const efforts = [];
    for (const entry of rawEfforts) {
      const eid = typeof entry === 'string'
        ? entry
        : (typeof entry?.reasoningEffort === 'string' ? entry.reasoningEffort : entry?.id);
      if (typeof eid === 'string' && eid && !efforts.includes(eid)) efforts.push(eid);
    }
    const rawDefaultEffort = typeof item.defaultReasoningEffort === 'string'
      ? item.defaultReasoningEffort
      : (typeof item.defaultEffort === 'string' ? item.defaultEffort : undefined);
    const defaultEffort = rawDefaultEffort && efforts.includes(rawDefaultEffort)
      ? rawDefaultEffort
      : (efforts.includes('high') ? 'high' : efforts[0]);
    const label = typeof item.displayName === 'string' && item.displayName.trim()
      ? item.displayName.trim()
      : (typeof item.name === 'string' && item.name.trim() ? item.name.trim() : id);
    out.push({
      id,
      name: label,
      provider: CODEX_CLI,
      ...(typeof item.description === 'string' && item.description ? { description: item.description } : {}),
      ...(item.isDefault === true ? { isDefault: true } : {}),
      ...(efforts.length ? { efforts, defaultEffort } : {}),
    });
  }
  return out;
}

/** JSON-RPC 2.0 NDJSON stdio client for one `codex app-server --stdio` process. */
export class CodexAppServerClient {
  #options;
  #child = null;
  #buffer = '';
  #stderr = '';
  #nextId = 1;
  #pending = new Map();
  #onNotification = null;
  #onRequest = null;
  #onClose = null;

  constructor(options) {
    this.#options = options;
    this.#onNotification = options.onNotification ?? null;
    this.#onRequest = options.onRequest ?? null;
    this.#onClose = options.onClose ?? null;
  }

  get running() {
    return this.#child !== null && this.#child.exitCode === null;
  }

  start() {
    if (this.running) return;
    const child = spawn(this.#options.command, [...(this.#options.commandArgs ?? []), 'app-server', '--stdio'], {
      cwd: this.#options.cwd ?? os.homedir(),
      env: buildEnv(this.#options.command),
      stdio: ['pipe', 'pipe', 'pipe'],
      windowsHide: true,
    });
    this.#child = child;
    this.#buffer = '';
    this.#stderr = '';

    child.stdout.setEncoding('utf8');
    child.stdout.on('data', chunk => {
      if (this.#child !== child) return;
      this.#onData(chunk);
    });
    child.stderr.setEncoding('utf8');
    child.stderr.on('data', chunk => {
      if (this.#child !== child) return;
      this.#stderr = (this.#stderr + String(chunk)).slice(-4000);
    });
    const fail = error => {
      if (this.#child !== child) return;
      this.#child = null;
      const err = error ?? new Error(this.#stderr.trim() || 'Codex CLI 进程意外退出。');
      err.stderr = this.#stderr;
      for (const [, p] of this.#pending) {
        clearTimeout(p.timer);
        p.reject(err);
      }
      this.#pending.clear();
      try { this.#onClose?.(err); } catch { /* ignore */ }
    };
    child.on('error', err => fail(err));
    child.stdin.on('error', err => fail(err));
    child.stdout.on('error', () => {});
    child.stderr.on('error', () => {});
    child.on('close', (code, sig) => {
      const detail = this.#stderr.trim();
      const msg = detail || `Codex CLI 已退出（code=${String(code)}, signal=${String(sig)}）。`;
      fail(new Error(msg));
    });
  }

  #write(obj) {
    if (!this.running) throw new Error('Codex CLI 进程未运行。');
    this.#child.stdin.write(JSON.stringify(obj) + '\n');
  }

  #onData(chunk) {
    this.#buffer += chunk;
    if (this.#buffer.length > MAX_BUFFER_BYTES) {
      this.stop();
      return;
    }
    let idx;
    while ((idx = this.#buffer.indexOf('\n')) >= 0) {
      const line = this.#buffer.slice(0, idx).trim();
      this.#buffer = this.#buffer.slice(idx + 1);
      if (!line) continue;
      let msg;
      try { msg = JSON.parse(line); } catch { continue; }
      this.#dispatch(msg);
    }
  }

  #dispatch(msg) {
    if (!msg || typeof msg !== 'object') return;
    if (msg.id !== undefined && typeof msg.method !== 'string') {
      const pending = this.#pending.get(msg.id);
      if (!pending) return;
      this.#pending.delete(msg.id);
      clearTimeout(pending.timer);
      if (msg.error) {
        const err = new Error(msg.error.message || 'Codex CLI JSON-RPC error.');
        err.rpcCode = msg.error.code;
        pending.reject(err);
      } else {
        pending.resolve(msg.result);
      }
      return;
    }
    if (msg.id !== undefined && typeof msg.method === 'string') {
      const id = msg.id;
      Promise.resolve()
        .then(() => {
          if (!this.#onRequest) throw new Error('Unsupported Codex server request: ' + msg.method);
          return this.#onRequest(msg.method, msg.params ?? {});
        })
        .then(result => {
          if (!this.running) return;
          this.#write({ jsonrpc: '2.0', id, result: result ?? {} });
        })
        .catch(err => {
          if (!this.running) return;
          this.#write({
            jsonrpc: '2.0',
            id,
            error: { code: -32000, message: err instanceof Error ? err.message : String(err) },
          });
        });
      return;
    }
    if (typeof msg.method === 'string') {
      try { this.#onNotification?.(msg.method, msg.params ?? {}); } catch { /* ignore */ }
    }
  }

  request(method, params = {}, timeoutMs = 25_000, signal) {
    this.start();
    signal?.throwIfAborted();
    const id = this.#nextId++;
    return new Promise((resolve, reject) => {
      const onAbort = () => {
        this.#pending.delete(id);
        clearTimeout(timer);
        reject(signal.reason ?? new DOMException('Aborted', 'AbortError'));
      };
      const timer = setTimeout(() => {
        signal?.removeEventListener('abort', onAbort);
        this.#pending.delete(id);
        reject(new Error(`Codex CLI 请求超时（${method}）。`));
      }, timeoutMs);
      timer.unref?.();
      signal?.addEventListener('abort', onAbort, { once: true });
      this.#pending.set(id, {
        timer,
        resolve: val => { signal?.removeEventListener('abort', onAbort); resolve(val); },
        reject: err => { signal?.removeEventListener('abort', onAbort); reject(err); },
      });
      try {
        this.#write({ jsonrpc: '2.0', id, method, params });
      } catch (err) {
        signal?.removeEventListener('abort', onAbort);
        clearTimeout(timer);
        this.#pending.delete(id);
        reject(err);
      }
    });
  }

  notify(method, params = {}) {
    if (!this.running) return;
    this.#write({ jsonrpc: '2.0', method, params });
  }

  stop() {
    const child = this.#child;
    this.#child = null;
    const err = new Error('Codex CLI 已停止。');
    for (const [, p] of this.#pending) {
      clearTimeout(p.timer);
      p.reject(err);
    }
    this.#pending.clear();
    terminateChild(child, 2_000);
    try { this.#onClose?.(err); } catch { /* ignore */ }
  }
}

async function discover(command, signal, makeClient) {
  const client = makeClient({ command, cwd: os.homedir() });
  try {
    await client.request('initialize', {
      clientInfo: { name: 'dsh-orac', title: 'DSH ORAC', version: manifest.version },
      capabilities: { experimentalApi: true },
    }, 15_000, signal);
    client.notify('initialized', {});
    const res = await client.request('model/list', { limit: 100 }, 15_000, signal);
    const list = normalizeCodexCliModels(res?.data ?? res);
    if (!list.length) throw new Error('Codex CLI 未返回可用模型。');
    return list;
  } finally {
    client.stop();
  }
}

function toResolvedModel(entry, contextWindow) {
  return {
    provider: CODEX_CLI,
    id: entry.id,
    name: entry.name,
    ...(entry.description ? { description: entry.description } : {}),
    inputModalities: ['text', 'image'],
    ...(typeof contextWindow === 'number' && contextWindow > 0 ? { context: { contextWindow } } : {}),
    ...(entry.efforts?.length ? {
      reasoning: {
        efforts: entry.efforts.map(v => ({ id: v, name: EFFORT_LABELS[v] || v })),
        ...(entry.defaultEffort ? { defaultEffort: entry.defaultEffort } : {}),
      },
    } : {}),
  };
}

/** One Codex CLI `app-server` child per active DSH session with durable thread ID, mode, and disk catalog. */
export function createCodexCli({
  onMetaChange = () => {},
  directory,
  command: initialCommand,
  resolveCommand,
  onCatalogChange,
  makeClient = options => new CodexAppServerClient(options),
  list,
  idleMs = IDLE_MS,
}) {
  let command = initialCommand;
  const lifetime = new AbortController();
  const live = new Map();
  const quota = localQuota(onMetaChange);
  const reading = new Map();
  async function withClient(cwd, callback) {
    const bin = ensureCommand(false);
    if (!bin) throw new Error(missingMsg);
    const client = makeClient({ command: bin, cwd });
    try {
      await client.request('initialize', {
        clientInfo: { name: 'dsh-orac', title: 'DSH ORAC', version: manifest.version },
        capabilities: { experimentalApi: true },
      }, 15_000, lifetime.signal);
      client.notify('initialized', {});
      return await callback(client, lifetime.signal);
    } finally { client.stop(); }
  }

  function refreshQuota(id, manual = true) {
    if (reading.has(id)) return reading.get(id);
    const task = (async () => {
      const entry = live.get(id);
      if (entry?.ready) return quota.refresh(id, entry.client, lifetime.signal);
      if (entry || !manual) return false;
      const record = JSON.parse(await readFile(fileOf(id), 'utf8'));
      return withClient(record.cwd, client => quota.refresh(id, client, lifetime.signal));
    })().finally(() => reading.delete(id));
    reading.set(id, task);
    return task;
  }
  const busy = new Set();
  const fileOf = id => path.join(directory, createHash('sha256').update(id).digest('hex') + '.json');
  const catalogFile = path.join(directory, 'catalog.json');
  const defaultEntry = { id: DEFAULT, name: 'Codex CLI 默认模型', provider: CODEX_CLI };

  let models = [];
  let freshUntil = 0;
  let contextWindow = 0;
  let lastSavedCatalog = '';
  let catalogSaving = Promise.resolve();
  let refreshing;

  try {
    const saved = JSON.parse(readFileSync(catalogFile, 'utf8'));
    if (Array.isArray(saved?.models) && saved.models.length > 0) {
      models = saved.models;
      if (typeof saved.fetchedAt === 'number' && Date.now() - saved.fetchedAt < CACHE_MS) {
        freshUntil = saved.fetchedAt + CACHE_MS;
      }
      if (typeof saved.contextWindow === 'number' && saved.contextWindow > 0) contextWindow = saved.contextWindow;
      lastSavedCatalog = JSON.stringify({ models, contextWindow });
    }
  } catch { /* no persisted catalog yet */ }

  function persistCatalog() {
    if (lifetime.signal.aborted || !models.length) return;
    const fp = JSON.stringify({ models, contextWindow });
    if (fp === lastSavedCatalog) return;
    lastSavedCatalog = fp;
    const payload = { models, fetchedAt: Date.now(), ...(contextWindow > 0 ? { contextWindow } : {}) };
    catalogSaving = catalogSaving.then(() => saveJsonAtomic(catalogFile, payload)).catch(() => {});
  }

  function remember(rawCatalog) {
    const normalized = Array.isArray(rawCatalog) && rawCatalog[0]?.provider === CODEX_CLI
      ? rawCatalog
      : normalizeCodexCliModels(rawCatalog);
    if (!normalized.length) return;
    const prevKey = JSON.stringify(models);
    models = normalized;
    freshUntil = Date.now() + CACHE_MS;
    persistCatalog();
    if (JSON.stringify(models) !== prevKey) {
      try { onCatalogChange?.(); } catch { /* ignore */ }
    }
  }

  function ensureCommand(reprobe = false) {
    if (!command && reprobe && typeof resolveCommand === 'function') command = resolveCommand();
    return command;
  }

  function preferredModel() {
    return models.find(m => m.isDefault)
      || models.find(m => m.id === 'gpt-6.3-astra')
      || models[0]
      || defaultEntry;
  }

  async function refresh(force = false) {
    const bin = ensureCommand(force);
    if (!bin) throw new Error(missingMsg);
    if (!force && Date.now() < freshUntil) return;
    if (force) freshUntil = 0;
    const runDiscover = list ?? ((cmd, sig) => discover(cmd, sig, makeClient));
    refreshing ??= runDiscover(bin, lifetime.signal).then(remember).finally(() => { refreshing = undefined; });
    await refreshing;
  }

  async function bind({ sessionId, workspace, mode = 'default' }) {
    const bin = ensureCommand(true);
    if (!bin) throw new Error(missingMsg);
    const chosenMode = VALID_MODES.includes(mode) ? mode : 'default';
    const cwd = await realpath(workspace);
    await mkdir(directory, { recursive: true, mode: 0o700 });
    await writeFile(fileOf(sessionId), JSON.stringify({ cwd, id: null, mode: chosenMode }), { flag: 'wx', mode: 0o600 });
  }

  function release(sessionId, entry) {
    if (!entry) return;
    if (live.get(sessionId) === entry) {
      live.delete(sessionId);
      onMetaChange(sessionId);
    }
    clearTimeout(entry.timer);
    entry.client.stop();
  }

  async function handleServerRequest(entry, method, params) {
    const turn = entry.turn;
    if (!turn || turn.signal.aborted) {
      if (method === 'item/tool/requestUserInput') return { answers: {} };
      if (method === 'item/permissions/requestApproval') return { permissions: {}, scope: 'turn' };
      if (method === 'execCommandApproval' || method === 'applyPatchApproval') {
        return { decision: { denied: { rejection: 'Cancelled.' } } };
      }
      return { decision: 'decline' };
    }

    if (method === 'item/commandExecution/requestApproval' || method === 'execCommandApproval') {
      const callId = String(params?.itemId || params?.callId || randomUUID());
      const commandText = formatCommand(params?.command ?? params?.parsedCmd ?? params?.argv);
      const workdir = typeof params?.cwd === 'string' && params.cwd ? params.cwd : entry.cwd;
      turn.emit({
        type: 'tool',
        id: callId,
        name: 'command_execution',
        status: 'approval',
        ...(commandText ? { command: commandText } : {}),
      });
      let approved = false;
      try {
        approved = await turn.approve({
          id: callId,
          name: 'command_execution',
          ...(commandText ? { command: commandText } : {}),
          workdir,
        }, turn.signal);
      } catch { /* deny on error */ }
      if (entry.turn !== turn || turn.signal.aborted) approved = false;
      turn.emit({
        type: 'tool',
        id: callId,
        name: 'command_execution',
        status: approved ? 'running' : 'declined',
        ...(commandText ? { command: commandText } : {}),
      });
      if (method === 'execCommandApproval') {
        return { decision: approved ? 'approved' : { denied: { rejection: '用户已拒绝此操作。' } } };
      }
      return { decision: approved ? 'accept' : 'decline' };
    }

    if (method === 'item/fileChange/requestApproval' || method === 'applyPatchApproval') {
      const callId = String(params?.itemId || params?.callId || randomUUID());
      const info = extractChanges(params?.changes ?? params?.fileChanges);
      const targetPath = info.path || (typeof params?.grantRoot === 'string' ? params.grantRoot : undefined);
      const change = info.diff && { ...info.diff, path: targetPath || '' };
      turn.emit({
        type: 'tool',
        id: callId,
        name: 'file_change',
        status: 'approval',
        ...(targetPath ? { path: targetPath } : {}),
        ...(change ? { diff: change } : {}),
      });
      let approved = false;
      try {
        approved = await turn.approve({
          id: callId,
          name: 'file_change',
          ...(targetPath ? { path: targetPath } : {}),
          ...(change ? { change } : {}),
        }, turn.signal);
      } catch { /* deny on error */ }
      if (entry.turn !== turn || turn.signal.aborted) approved = false;
      turn.emit({
        type: 'tool',
        id: callId,
        name: 'file_change',
        status: approved ? 'running' : 'declined',
        ...(targetPath ? { path: targetPath } : {}),
      });
      if (method === 'applyPatchApproval') {
        return { decision: approved ? 'approved' : { denied: { rejection: '用户已拒绝此操作。' } } };
      }
      return { decision: approved ? 'accept' : 'decline' };
    }

    if (method === 'item/permissions/requestApproval') {
      const callId = String(params?.itemId || randomUUID());
      const requested = params?.permissions && typeof params.permissions === 'object' ? params.permissions : {};
      const reason = typeof params?.reason === 'string' ? params.reason : undefined;
      let approved = false;
      try {
        approved = await turn.approve({
          id: callId,
          name: 'request_permissions',
          command: [reason, JSON.stringify(requested)].filter(Boolean).join('\n'),
        }, turn.signal);
      } catch { /* deny */ }
      if (entry.turn !== turn || turn.signal.aborted || approved !== true) {
        return { permissions: {}, scope: 'turn' };
      }
      const granted = {};
      if (requested.fileSystem && typeof requested.fileSystem === 'object') granted.fileSystem = requested.fileSystem;
      if (requested.network && typeof requested.network === 'object') granted.network = requested.network;
      return { permissions: granted, scope: 'turn' };
    }

    if (method === 'item/tool/requestUserInput' && typeof turn.ask === 'function') {
      const rawQuestions = Array.isArray(params?.questions) ? params.questions : [];
      const questions = rawQuestions.map((q, idx) => ({
        id: typeof q?.id === 'string' && q.id ? q.id : `q${idx + 1}`,
        header: typeof q?.header === 'string' ? q.header : '',
        question: typeof q?.question === 'string' ? q.question : '',
        isSecret: q?.isSecret === true,
        options: Array.isArray(q?.options)
          ? q.options
            .filter(opt => opt && typeof opt.label === 'string' && opt.label)
            .map(opt => ({ label: opt.label, ...(typeof opt.description === 'string' ? { description: opt.description } : {}) }))
          : [],
      }));
      try {
        const result = await turn.ask({
          id: String(params?.itemId || randomUUID()),
          type: 'toolInput',
          questions,
        }, turn.signal);
        if (entry.turn !== turn || turn.signal.aborted) return { answers: {} };
        const mapped = {};
        for (const q of questions) {
          const val = result?.[q.id];
          const list = Array.isArray(val) ? val : (typeof val === 'string' && val ? [val] : []);
          if (list.length) mapped[q.id] = { answers: list.map(String) };
        }
        return { answers: mapped };
      } catch {
        return { answers: {} };
      }
    }

    throw new Error('Unsupported Codex CLI server request: ' + method);
  }

  function handleNotification(entry, method, params) {
    if (method === 'account/rateLimits/updated') {
      if (live.get(entry.sessionId) === entry && (!params.rateLimits?.limitId || params.rateLimits.limitId === 'codex')) {
        quota.update(entry.sessionId, params);
      }
      return;
    }
    const turn = entry.turn;
    if (!turn) return;
    if (typeof params?.threadId === 'string' && entry.id && params.threadId !== entry.id) return;

    if (method === 'thread/tokenUsage/updated' && params?.tokenUsage) {
      const last = params.tokenUsage.last;
      if (last && typeof last === 'object') {
        turn.lastUsage = {
          inputTokens: Number(last.inputTokens || 0),
          outputTokens: Number(last.outputTokens || 0),
          totalTokens: Number(last.totalTokens || 0),
          ...(Number(last.cachedInputTokens || 0) > 0 ? { cacheReadTokens: Number(last.cachedInputTokens) } : {}),
        };
      }
      if (typeof params.tokenUsage.modelContextWindow === 'number' && params.tokenUsage.modelContextWindow > 0) {
        if (params.tokenUsage.modelContextWindow !== contextWindow) {
          contextWindow = params.tokenUsage.modelContextWindow;
          persistCatalog();
        }
      }
      return;
    }

    if (method === 'error' && params?.willRetry !== true) {
      const detail = typeof params?.error?.message === 'string' && params.error.message
        ? params.error.message
        : (typeof params?.message === 'string' ? params.message : '');
      if (detail) turn.lastError = detail;
      return;
    }

    if (method === 'turn/started' && typeof params?.turn?.id === 'string' && params.turn.id) {
      turn.id ??= params.turn.id;
      return;
    }

    if (method === 'turn/completed') {
      const completedId = params?.turn?.id;
      if (!turn.id || !completedId || completedId === turn.id) {
        turn.complete(params?.turn ?? {});
      }
      return;
    }

    if (turn.id && typeof params?.turnId === 'string' && params.turnId !== turn.id) return;

    if (method === 'turn/diff/updated' && typeof params.diff === 'string') {
      turn.emit({ type: 'turn-diff', patch: params.diff });
      return;
    }

    if ((method === 'item/agentMessage/delta' || method === 'item/plan/delta') && typeof params?.delta === 'string' && params.delta) {
      turn.emit({ type: 'text', id: params.itemId || 'codex-msg', text: params.delta });
      return;
    }

    if ((method === 'item/reasoning/textDelta' || method === 'item/reasoning/summaryTextDelta')
      && typeof params?.delta === 'string' && params.delta) {
      turn.emit({ type: 'reasoning', text: params.delta });
      return;
    }

    if (method === 'item/fileChange/patchUpdated' && typeof params?.itemId === 'string') {
      const info = extractChanges(params.changes);
      if (info.diff) {
        turn.emit({
          type: 'tool',
          id: params.itemId,
          name: 'file_change',
          status: 'running',
          statusChanged: false,
          ...(info.path ? { path: info.path } : {}),
          diff: info.diff,
        });
      }
      return;
    }

    if (method === 'item/started' && params?.item && typeof params.item === 'object') {
      const item = params.item;
      if (!item.id) return;
      if (item.type === 'commandExecution') {
        const cmd = formatCommand(item.command ?? item.parsedCmd);
        turn.tools.set(item.id, { name: 'command_execution', command: cmd });
        turn.emit({ type: 'tool', id: item.id, name: 'command_execution', status: 'running', ...(cmd ? { command: cmd } : {}) });
      } else if (item.type === 'fileChange') {
        const info = extractChanges(item.changes);
        turn.tools.set(item.id, { name: 'file_change', path: info.path });
        turn.emit({
          type: 'tool',
          id: item.id,
          name: 'file_change',
          status: 'running',
          ...(info.path ? { path: info.path } : {}),
          ...(info.diff ? { diff: info.diff } : {}),
        });
      } else if (item.type === 'mcpToolCall') {
        const name = 'mcp:' + String(item.server ?? '') + '.' + String(item.tool ?? '');
        turn.tools.set(item.id, { name });
        turn.emit({ type: 'tool', id: item.id, name, status: 'running' });
      } else if (item.type === 'webSearch') {
        const cmd = typeof item.query === 'string' ? item.query : undefined;
        turn.tools.set(item.id, { name: 'web_search', command: cmd });
        turn.emit({ type: 'tool', id: item.id, name: 'web_search', status: 'running', ...(cmd ? { command: cmd } : {}) });
      } else if (item.type === 'collabAgentToolCall') {
        const name = 'subagent:' + String(item.tool ?? 'agent');
        turn.tools.set(item.id, { name });
        turn.emit({ type: 'tool', id: item.id, name, status: 'running' });
      }
      return;
    }

    if (method === 'item/completed' && params?.item && typeof params.item === 'object') {
      const item = params.item;
      if (!item.id) return;
      if ((item.type === 'agentMessage' || item.type === 'plan') && typeof item.text === 'string') {
        turn.emit({ type: 'text', id: item.id, text: item.text, complete: true });
        return;
      }
      if (['commandExecution', 'fileChange', 'mcpToolCall', 'webSearch', 'collabAgentToolCall'].includes(item.type)) {
        const prior = turn.tools.get(item.id);
        const name = prior?.name || (item.type === 'commandExecution' ? 'command_execution'
          : item.type === 'fileChange' ? 'file_change'
            : item.type === 'webSearch' ? 'web_search' : item.type);
        const status = item.status === 'failed' ? 'failed'
          : item.status === 'declined' ? 'declined'
            : ['interrupted', 'stopped', 'cancelled', 'canceled'].includes(item.status) ? 'stopped' : 'completed';
        const commandText = prior?.command || formatCommand(item.command ?? item.query);
        const changeInfo = item.type === 'fileChange' ? extractChanges(item.changes) : null;
        const targetPath = changeInfo?.path || prior?.path;
        const output = extractToolText(item.aggregatedOutput ?? item.result ?? item.error ?? item.output);
        turn.emit({
          type: 'tool',
          id: item.id,
          name,
          status,
          ...(commandText ? { command: commandText } : {}),
          ...(targetPath ? { path: targetPath } : {}),
          ...(output ? { output } : {}),
          ...(changeInfo?.diff ? { diff: { ...changeInfo.diff, path: targetPath || '' } } : {}),
        });
      }
    }
  }

  async function open(sessionId, cwd, targetModel, signal) {
    const bin = ensureCommand(false);
    if (!bin) throw new Error(missingMsg);
    const file = fileOf(sessionId);
    let record;
    try {
      record = JSON.parse(await readFile(file, 'utf8'));
    } catch {
      throw new Error('缺少 Codex CLI 会话绑定，请从 ORAC 的新建会话入口创建。');
    }
    if (record.cwd !== cwd || (record.id !== null && !validId(record.id))) {
      throw new Error('Codex CLI 会话与当前工作区不匹配，请新建会话。');
    }
    signal.throwIfAborted();
    const targetMode = VALID_MODES.includes(record.mode) ? record.mode : 'default';
    const pol = modePolicies(targetMode);
    const entry = {
      sessionId, cwd,
      id: record.id,
      mode: targetMode,
      model: targetModel || DEFAULT,
      turn: null,
    };
    const client = makeClient({
      command: bin,
      cwd,
      onNotification: (method, params) => handleNotification(entry, method, params),
      onRequest: (method, params) => handleServerRequest(entry, method, params),
      onClose: err => {
        if (entry.turn) entry.turn.fail(err);
        if (live.get(sessionId) === entry) {
          live.delete(sessionId);
          clearTimeout(entry.timer);
          onMetaChange(sessionId);
        }
      },
    });
    entry.client = client;
    live.set(sessionId, entry);
    onMetaChange(sessionId);
    const cancel = () => client.stop();
    signal.addEventListener('abort', cancel, { once: true });
    try {
      await client.request('initialize', {
        clientInfo: { name: 'dsh-orac', title: 'DSH ORAC', version: manifest.version },
        capabilities: { experimentalApi: true },
      }, 15_000, signal);
      client.notify('initialized', {});
      signal.throwIfAborted();

      if (entry.id === null) {
        const res = await client.request('thread/start', {
          cwd,
          ...(targetModel && targetModel !== DEFAULT ? { model: targetModel } : {}),
          approvalPolicy: pol.approvalPolicy,
          sandbox: pol.sandbox,
        }, 30_000, signal);
        const threadId = res?.thread?.id;
        if (!validId(threadId)) throw new Error('Codex CLI 未返回有效的会话线程 ID。');
        entry.id = threadId;
        await saveJsonAtomic(file, { id: entry.id, cwd, mode: entry.mode });
      } else {
        const res = await client.request('thread/resume', {
          threadId: entry.id,
          cwd,
          approvalPolicy: pol.approvalPolicy,
          sandbox: pol.sandbox,
        }, 30_000, signal);
        const resumedId = res?.thread?.id;
        if (resumedId && resumedId !== entry.id) {
          throw new Error('Codex CLI 返回了不同的会话线程，已停止恢复。');
        }
      }
      signal.throwIfAborted();
      entry.ready = true;
      onMetaChange(sessionId);
      void refreshQuota(sessionId, false).catch(() => {});
      return entry;
    } catch (err) {
      release(sessionId, entry);
      throw err;
    } finally {
      signal.removeEventListener('abort', cancel);
    }
  }

  async function run(input, { emit, approve, ask }) {
    const { sessionId, workspace, model = DEFAULT, reasoningEffort, text, images } = input;
    const bin = ensureCommand(false);
    if (!bin) throw new Error(missingMsg);
    if (busy.has(sessionId)) throw new Error('此 Codex CLI 会话正在运行，请稍后重试。');
    const signal = AbortSignal.any([input.signal, lifetime.signal]);
    signal.throwIfAborted();
    busy.add(sessionId);

    let entry = live.get(sessionId);
    if (entry) clearTimeout(entry.timer);
    let deadline;
    const abort = () => {
      if (entry?.turn?.id && entry.id && entry.client.running) {
        void entry.client.request('turn/interrupt', { threadId: entry.id, turnId: entry.turn.id }, 2000).catch(() => {});
      }
      entry?.turn?.fail(signal.reason ?? new DOMException('Aborted', 'AbortError'));
      deadline = setTimeout(() => entry?.client.stop(), 1800);
      deadline.unref?.();
    };
    let keep = false;
    try {
      const cwd = await realpath(workspace);
      if (entry && entry.cwd !== cwd) throw new Error('Codex CLI 工作区路径已变化，请新建会话。');
      const modelMeta = models.find(m => m.id === model);
      const effectiveEffort = modelMeta?.efforts?.length
        ? (reasoningEffort && modelMeta.efforts.includes(reasoningEffort)
          ? reasoningEffort
          : clampEffort(modelMeta.efforts, reasoningEffort, modelMeta.defaultEffort))
        : (typeof reasoningEffort === 'string' && reasoningEffort ? reasoningEffort : undefined);

      if (!entry?.client.running) {
        entry = await open(sessionId, cwd, model, signal);
      }
      entry.model = model;
      signal.throwIfAborted();
      signal.addEventListener('abort', abort, { once: true });

      const turnDone = Promise.withResolvers();
      let settled = false;
      const turn = {
        id: null,
        emit,
        approve,
        ask,
        signal,
        tools: new Map(),
        lastUsage: null,
        lastError: null,
        complete(result) {
          if (settled) return;
          settled = true;
          turnDone.resolve(result);
        },
        fail(err) {
          if (settled) return;
          settled = true;
          turnDone.reject(err);
        },
      };
      entry.turn = turn;

      const turnInput = [];
      if (text) turnInput.push({ type: 'text', text, text_elements: [] });
      for (const img of images ?? []) {
        turnInput.push({
          type: 'image',
          url: `data:${img.mimeType || 'image/png'};base64,${img.data}`,
          detail: 'auto',
        });
      }

      const pol = modePolicies(entry.mode);
      const concreteModel = model && model !== DEFAULT ? model : undefined;
      const started = await entry.client.request('turn/start', {
        threadId: entry.id,
        input: turnInput,
        ...(concreteModel ? { model: concreteModel } : {}),
        ...(effectiveEffort ? { effort: effectiveEffort } : {}),
        approvalPolicy: pol.approvalPolicy,
        sandboxPolicy: pol.sandboxPolicy,
        ...(entry.mode === 'plan' && concreteModel ? {
          collaborationMode: {
            mode: 'plan',
            settings: {
              model: concreteModel,
              reasoning_effort: effectiveEffort ?? null,
              developer_instructions: null,
            },
          },
        } : {}),
      }, 30_000, signal);

      if (started?.turn?.id) turn.id ??= started.turn.id;
      const finalTurn = await turnDone.promise;
      signal.throwIfAborted();

      if (finalTurn?.status === 'failed') {
        const detail = typeof finalTurn.error === 'string'
          ? finalTurn.error
          : (finalTurn.error?.message || turn.lastError || 'Codex CLI 未能完成本次回复。');
        throw new Error(detail);
      }
      if (finalTurn?.status === 'interrupted') {
        throw new Error('Codex CLI 回复已中断。');
      }
      if (turn.lastUsage) emit({ type: 'usage', usage: turn.lastUsage });
      keep = true;
    } catch (error) {
      throw failure(error);
    } finally {
      signal.removeEventListener('abort', abort);
      clearTimeout(deadline);
      busy.delete(sessionId);
      if (entry) {
        entry.turn = null;
        if (!keep || signal.aborted) release(sessionId, entry);
        else {
          entry.timer = setTimeout(() => release(sessionId, entry), idleMs);
          entry.timer.unref?.();
        }
      }
    }
  }

  async function setMode(sessionId, mode) {
    if (!VALID_MODES.includes(mode)) throw new Error('不支持的 Codex CLI 模式。');
    const file = fileOf(sessionId);
    let record;
    try {
      record = JSON.parse(await readFile(file, 'utf8'));
    } catch {
      throw new Error('未找到 Codex CLI 会话绑定。');
    }
    record.mode = mode;
    await saveJsonAtomic(file, record);
    const entry = live.get(sessionId);
    if (entry) entry.mode = mode;
    return { mode };
  }

  async function sessionInfo(sessionId) {
    const entry = live.get(sessionId);
    if (entry) {
      return {
        bound: true,
        mode: entry.mode,
        modes: VALID_MODES,
        currentModel: entry.model || preferredModel().id,
        connectionStatus: entry.ready ? 'connected' : 'connecting',
        ...quota.read(sessionId),
        busy: busy.has(sessionId),
      };
    }
    try {
      const record = JSON.parse(await readFile(fileOf(sessionId), 'utf8'));
      return {
        bound: true,
        mode: VALID_MODES.includes(record.mode) ? record.mode : 'default',
        modes: VALID_MODES,
        currentModel: preferredModel().id,
        connectionStatus: 'disconnected',
        ...quota.read(sessionId),
        busy: false,
      };
    } catch {
      return null;
    }
  }

  async function pruneBindings(validSessionIds) {
    const keep = new Set(Array.from(validSessionIds, id => createHash('sha256').update(id).digest('hex') + '.json'));
    keep.add('catalog.json');
    let removed = 0;
    try {
      for (const file of await readdir(directory)) {
        if (!file.endsWith('.json') || keep.has(file)) continue;
        await rm(path.join(directory, file), { force: true }).catch(() => {});
        removed += 1;
      }
    } catch { /* ignore */ }
    return removed;
  }

  return {
    provider: CODEX_CLI,
    name: NAME,
    errorCode: 'CODEX_CLI_ERROR',
    ...codexHistory(withClient),
    async bindExisting({ sessionId, workspace, externalId }) {
      if (!ensureCommand(true)) throw new Error(missingMsg);
      if (!validId(externalId)) throw new Error('无效的终端会话 ID。');
      const cwd = await realpath(workspace);
      await mkdir(directory, { recursive: true, mode: 0o700 });
      await writeFile(fileOf(sessionId), JSON.stringify({ cwd, id: externalId, mode: 'default' }), { flag: 'wx', mode: 0o600 });
    },
    bind, run, setMode, sessionInfo, pruneBindings, refreshQuota,
    async describe(params) {
      let error;
      const force = params.get('refresh') === '1';
      const bin = ensureCommand(force);
      if (bin && (params.get('models') === '1' || force)) {
        try {
          await refresh(force);
        } catch (cause) {
          error = failure(cause).message.includes('登录') ? 'login' : 'models';
        }
      }
      const listOut = models.length ? models : [defaultEntry];
      return {
        available: !!bin,
        models: listOut.map(m => ({
          id: m.id,
          name: m.name,
          ...(m.isDefault ? { isDefault: true } : {}),
          ...(m.efforts?.length ? { efforts: m.efforts, defaultEffort: m.defaultEffort } : {}),
        })),
        error,
        cached: Date.now() < freshUntil,
      };
    },
    status() {
      return { available: !!command, models: models.length };
    },
    async model({ model }) {
      const bin = ensureCommand(true);
      if (!bin) throw new Error(missingMsg);
      if (!models.length || (model && model !== DEFAULT && !models.some(m => m.id === model))) {
        await refresh().catch(() => {});
      }
      if (!model || model === DEFAULT) {
        const chosen = preferredModel();
        return {
          model: chosen.id,
          ...(chosen.defaultEffort ? { reasoningEffort: chosen.defaultEffort } : {}),
        };
      }
      if (!validId(model)) throw new Error('请选择可用的 Codex CLI 模型。');
      const found = models.find(m => m.id === model);
      return {
        model,
        ...(found?.defaultEffort ? { reasoningEffort: found.defaultEffort } : {}),
      };
    },
    async listModels() {
      if (!ensureCommand(false)) return [];
      const listOut = models.length ? models : [defaultEntry];
      return listOut.map(m => toResolvedModel(m, contextWindow));
    },
    async resolveModel(_provider, id) {
      if (!validId(id)) throw new Error('无效的 Codex CLI 模型。');
      const found = models.find(m => m.id === id);
      if (found) return toResolvedModel(found, contextWindow);
      if (id === DEFAULT) return toResolvedModel(defaultEntry, contextWindow);
      return toResolvedModel({ id, name: id, provider: CODEX_CLI }, contextWindow);
    },
    signal: lifetime.signal,
    dispose() {
      lifetime.abort();
      for (const [id, entry] of live) release(id, entry);
    },
  };
}

export function registerCodexCli(ctx, config = {}, extra = {}) {
  const resolveCommand = () => findCodexCli(config.codexCliCommand);
  const route = createCodexCli({
    directory: path.join(ctx.profileContext.dir, 'dsh-orac', 'codex-cli'),
    command: resolveCommand(),
    onMetaChange: id => extra.activity?.notify?.(id, { codexCli: true }),
    resolveCommand,
    onCatalogChange: () => { try { ctx.emit?.('llm/adapters-updated'); } catch { /* ignore */ } },
  });
  ctx.effect(() => () => route.dispose());
  ctx.llm.registerAdapter([CODEX_CLI], createAgentAdapter(ctx, route.signal, route, extra));
  registerPicker(ctx, {
    path: 'codex-cli',
    provider: CODEX_CLI,
    name: NAME,
    describe: route.describe,
    model: route.model,
    prepare: route.bind,
  });
  return route;
}

/**
 * Native local Claude Code CLI (`claude`) route for ORAC.
 *
 * Uses Claude Code's bidirectional NDJSON stream-json + stdio control protocol:
 * - Zero external dependencies; spawns `claude -p --verbose --input-format stream-json
 *   --output-format stream-json --include-partial-messages --permission-prompt-tool stdio`.
 * - Live model & effort discovery via `control_request: initialize` with atomic disk caching.
 * - One persistent child per active DSH session, idle-released after 5 min, resumed
 *   cross-process via `--resume <sessionId>` (never silently creates a fresh session on failure).
 * - Single-shot DSH approval on `can_use_tool`, native `AskUserQuestion` bridging,
 *   structured tool cards + unified diffs, streaming text + thinking, mode & model switching.
 */

import { spawn } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { accessSync, constants, readdirSync, readFileSync, statSync } from 'node:fs';
import { mkdir, readdir, readFile, realpath, rename, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

import { clampEffort } from './antigravity.js';
import { CLAUDE_CODE, createAgentAdapter, registerPicker } from './route.js';

const DEFAULT = 'claude-default';
const NAME = 'Claude Code CLI';
const CACHE_MS = 15 * 60_000;
const IDLE_MS = 5 * 60_000;
const MAX_BUFFER_BYTES = 32 * 1024 * 1024;
const VALID_MODES = ['default', 'plan', 'accept-edits', 'auto'];
const TO_CLAUDE_MODE = { default: 'default', plan: 'plan', 'accept-edits': 'acceptEdits', auto: 'auto' };
const EFFORT_LABELS = { low: 'Low', medium: 'Medium', high: 'High', xhigh: 'XHigh', max: 'Max' };
const validId = id => typeof id === 'string' && /^[a-zA-Z0-9][a-zA-Z0-9._:/[\]-]{0,199}$/u.test(id);
const missingMsg = '未找到 Claude Code CLI，请安装 claude 或设置 claudeCodeCommand。';

export function findClaudeCode(configured) {
  const name = configured || (process.platform === 'win32' ? 'claude.exe' : 'claude');
  const nvmDirs = [];
  try {
    const nvmRoot = path.join(os.homedir(), '.nvm', 'versions', 'node');
    for (const version of readdirSync(nvmRoot).sort().reverse()) {
      nvmDirs.push(path.join(nvmRoot, version, 'bin'));
    }
  } catch { /* nvm not present */ }
  const folders = [
    ...String(process.env.PATH ?? '').split(path.delimiter),
    path.join(os.homedir(), '.local', 'bin'),
    ...nvmDirs,
    '/opt/homebrew/bin',
    '/usr/local/bin',
  ];
  const files = path.isAbsolute(name)
    ? [name]
    : folders.filter(folder => path.isAbsolute(folder)).map(folder => path.join(folder, name));
  return files.find(file => {
    try {
      accessSync(file, constants.X_OK);
      return statSync(file).isFile();
    } catch { return false; }
  });
}

function buildEnv(command) {
  const env = { ...process.env };
  delete env.CLAUDECODE;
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

async function saveJsonAtomic(file, value) {
  await mkdir(path.dirname(file), { recursive: true, mode: 0o700 });
  const temp = file + '.' + randomUUID() + '.tmp';
  try {
    await writeFile(temp, JSON.stringify(value), { mode: 0o600, flag: 'wx' });
    await rename(temp, file);
  } finally {
    await rm(temp, { force: true }).catch(() => {});
  }
}

function failure(error) {
  const text = [error?.message, error?.stderr].filter(Boolean).join('\n');
  if (/not logged in|please (?:sign|log) in|authentication|unauthorized|oauth|api key|anthropic_api_key/i.test(text)) {
    return new Error('Claude Code 需要登录，请在终端运行 claude login 后重试。');
  }
  if (/no conversation found|failed to resume|session.*not found|could not resume/i.test(text)) {
    return new Error('Claude Code 无法恢复原会话，请从 ORAC 新建会话。');
  }
  if (error?.code === 'ENOENT') return new Error(missingMsg);
  return error instanceof Error ? error : new Error(String(error));
}

function describeTool(name, input) {
  const obj = input && typeof input === 'object' ? input : {};
  let command;
  let targetPath;
  let change;
  if (typeof obj.command === 'string' && obj.command.trim()) command = obj.command;
  if (typeof obj.file_path === 'string' && obj.file_path) targetPath = obj.file_path;
  else if (typeof obj.path === 'string' && obj.path) targetPath = obj.path;
  else if (typeof obj.notebook_path === 'string' && obj.notebook_path) targetPath = obj.notebook_path;

  if ((name === 'Edit' || name === 'StrReplace') && (typeof obj.old_string === 'string' || typeof obj.new_string === 'string')) {
    change = { before: String(obj.old_string ?? ''), after: String(obj.new_string ?? '') };
  } else if (name === 'Write' && typeof obj.content === 'string') {
    change = { before: '', after: obj.content };
  } else if (name === 'MultiEdit' && Array.isArray(obj.edits) && obj.edits.length > 0) {
    change = {
      before: obj.edits.map(e => String(e?.old_string ?? '')).join('\n---\n'),
      after: obj.edits.map(e => String(e?.new_string ?? '')).join('\n---\n'),
    };
  }
  return { command, path: targetPath, change };
}

function extractResultText(content) {
  if (typeof content === 'string') return content.trim() || undefined;
  if (Array.isArray(content)) {
    const parts = [];
    for (const item of content) {
      if (typeof item === 'string') parts.push(item);
      else if (item && typeof item.text === 'string') parts.push(item.text);
    }
    const text = parts.filter(Boolean).join('\n').trim();
    return text || undefined;
  }
  return undefined;
}

export function normalizeClaudeModels(rawList) {
  if (!Array.isArray(rawList)) return [];
  const out = [];
  const seen = new Set();
  for (const item of rawList) {
    const rawId = typeof item?.value === 'string' && item.value ? item.value : item?.id;
    if (!rawId || !validId(rawId)) continue;
    const id = rawId === 'default' ? DEFAULT : rawId;
    if (seen.has(id)) continue;
    seen.add(id);
    const label = id === DEFAULT
      ? (item.resolvedModel ? `CLI 默认 (${item.resolvedModel})` : 'Claude Code 默认模型')
      : (typeof item.displayName === 'string' && item.displayName.trim() ? item.displayName.trim() : id);
    const efforts = Array.isArray(item.supportedEffortLevels)
      ? item.supportedEffortLevels.filter(e => typeof e === 'string' && e in EFFORT_LABELS)
      : (Array.isArray(item.efforts) ? item.efforts.filter(e => typeof e === 'string' && e in EFFORT_LABELS) : []);
    const defaultEffort = efforts.includes(item.defaultEffort) ? item.defaultEffort : (efforts.includes('high') ? 'high' : efforts[0]);
    out.push({
      id,
      name: label,
      provider: CLAUDE_CODE,
      ...(typeof item.description === 'string' && item.description ? { description: item.description } : {}),
      ...(efforts.length ? { efforts, defaultEffort } : {}),
    });
  }
  return out;
}

/** Bidirectional NDJSON stdio client for one `claude -p --input-format stream-json --output-format stream-json` process. */
export class ClaudeProcess {
  #options;
  #child = null;
  #buffer = '';
  #stderr = '';
  #pendingControls = new Map();
  #turnHandler = null;
  #onControlRequest = null;

  constructor(options) {
    this.#options = options;
    this.#onControlRequest = options.onControlRequest ?? null;
  }

  get running() {
    return this.#child !== null && this.#child.exitCode === null;
  }

  start() {
    if (this.running) return;
    const args = [
      '-p', '--verbose',
      '--input-format', 'stream-json',
      '--output-format', 'stream-json',
      '--include-partial-messages',
      '--permission-prompt-tool', 'stdio',
      ...(this.#options.resumeId ? ['--resume', this.#options.resumeId] : []),
      ...(this.#options.permissionMode ? ['--permission-mode', this.#options.permissionMode] : []),
      ...(this.#options.model && this.#options.model !== DEFAULT ? ['--model', this.#options.model] : []),
      ...(this.#options.effort ? ['--effort', this.#options.effort] : []),
    ];
    const child = spawn(this.#options.command, args, {
      cwd: this.#options.cwd ?? os.homedir(),
      env: buildEnv(this.#options.command),
      stdio: ['pipe', 'pipe', 'pipe'],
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
      const err = error ?? new Error(this.#stderr.trim() || 'Claude Code 进程意外退出。');
      err.stderr = this.#stderr;
      for (const [, p] of this.#pendingControls) {
        clearTimeout(p.timer);
        p.reject(err);
      }
      this.#pendingControls.clear();
      if (this.#turnHandler) {
        const h = this.#turnHandler;
        this.#turnHandler = null;
        h.reject(err);
      }
    };
    child.on('error', err => fail(err));
    child.stdin.on('error', err => fail(err));
    child.stdout.on('error', () => {});
    child.stderr.on('error', () => {});
    child.on('exit', (code, sig) => {
      const detail = this.#stderr.trim();
      const msg = detail || `Claude Code 已退出（code=${String(code)}, signal=${String(sig)}）。`;
      fail(new Error(msg));
    });
  }

  #write(obj) {
    if (!this.running) throw new Error('Claude Code 进程未运行。');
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
    if (msg.type === 'control_response') {
      const resp = msg.response ?? {};
      const id = resp.request_id;
      const pending = this.#pendingControls.get(id);
      if (!pending) return;
      this.#pendingControls.delete(id);
      clearTimeout(pending.timer);
      if (resp.subtype === 'error') {
        pending.reject(new Error(resp.error || 'Claude Code control request failed.'));
      } else {
        pending.resolve(resp.response ?? {});
      }
      return;
    }
    if (msg.type === 'control_request') {
      const reqId = msg.request_id;
      const request = msg.request ?? {};
      Promise.resolve()
        .then(() => (this.#onControlRequest ? this.#onControlRequest(request) : { behavior: 'deny', message: 'Denied.' }))
        .then(response => {
          if (!this.running) return;
          this.#write({
            type: 'control_response',
            response: { subtype: 'success', request_id: reqId, response },
          });
        })
        .catch(err => {
          if (!this.running) return;
          this.#write({
            type: 'control_response',
            response: { subtype: 'error', request_id: reqId, error: err instanceof Error ? err.message : String(err) },
          });
        });
      return;
    }
    this.#turnHandler?.onMessage(msg);
  }

  async sendControl(request, timeoutMs = 15_000, signal) {
    this.start();
    signal?.throwIfAborted();
    const requestId = 'ctrl-' + randomUUID();
    return new Promise((resolve, reject) => {
      const onAbort = () => {
        this.#pendingControls.delete(requestId);
        clearTimeout(timer);
        reject(signal.reason ?? new DOMException('Aborted', 'AbortError'));
      };
      const timer = setTimeout(() => {
        signal?.removeEventListener('abort', onAbort);
        this.#pendingControls.delete(requestId);
        reject(new Error(`Claude Code 控制请求超时（${request.subtype}）。`));
      }, timeoutMs);
      timer.unref?.();
      signal?.addEventListener('abort', onAbort, { once: true });
      this.#pendingControls.set(requestId, {
        timer,
        resolve: val => { signal?.removeEventListener('abort', onAbort); resolve(val); },
        reject: err => { signal?.removeEventListener('abort', onAbort); reject(err); },
      });
      try {
        this.#write({ type: 'control_request', request_id: requestId, request });
      } catch (err) {
        signal?.removeEventListener('abort', onAbort);
        clearTimeout(timer);
        this.#pendingControls.delete(requestId);
        reject(err);
      }
    });
  }

  async initialize(signal) {
    return this.sendControl({ subtype: 'initialize' }, 15_000, signal);
  }

  async setModel(model, signal) {
    return this.sendControl({ subtype: 'set_model', model: model === DEFAULT ? 'default' : model }, 10_000, signal);
  }

  async setPermissionMode(mode, signal) {
    return this.sendControl({ subtype: 'set_permission_mode', mode }, 10_000, signal);
  }

  async interrupt() {
    if (!this.running) return;
    try { await this.sendControl({ subtype: 'interrupt' }, 2000); } catch { /* best effort */ }
  }

  sendTurn({ content, signal, onMessage }) {
    this.start();
    signal?.throwIfAborted();
    return new Promise((resolve, reject) => {
      const cleanup = () => {
        signal?.removeEventListener('abort', onAbort);
        if (this.#turnHandler === handler) this.#turnHandler = null;
      };
      const onAbort = () => {
        void this.interrupt();
        cleanup();
        reject(signal.reason ?? new DOMException('Aborted', 'AbortError'));
      };
      const handler = {
        onMessage: msg => {
          onMessage?.(msg);
          if (msg.type === 'result') {
            cleanup();
            resolve(msg);
          }
        },
        reject: err => {
          cleanup();
          reject(err);
        },
      };
      this.#turnHandler = handler;
      signal?.addEventListener('abort', onAbort, { once: true });
      try {
        this.#write({ type: 'user', message: { role: 'user', content } });
      } catch (err) {
        cleanup();
        reject(err);
      }
    });
  }

  stop() {
    const child = this.#child;
    this.#child = null;
    for (const [, p] of this.#pendingControls) {
      clearTimeout(p.timer);
      p.reject(new Error('Claude Code 已停止。'));
    }
    this.#pendingControls.clear();
    if (this.#turnHandler) {
      const h = this.#turnHandler;
      this.#turnHandler = null;
      h.reject(new Error('Claude Code 已停止。'));
    }
    if (child) {
      try { child.stdin.end(); } catch { /* ignore */ }
      try { child.kill(); } catch { /* ignore */ }
    }
  }
}

async function discover(command, signal, makeClient) {
  const client = makeClient({ command, cwd: os.homedir() });
  try {
    const init = await client.initialize(signal);
    const list = normalizeClaudeModels(init?.models);
    if (!list.length) throw new Error('Claude Code 未返回可用模型。');
    return list;
  } finally {
    client.stop();
  }
}

function toResolvedModel(entry, contextWindow) {
  return {
    provider: CLAUDE_CODE,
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

/** One Claude Code child per active DSH session with durable session ID, mode, and disk model catalog. */
export function createClaudeCode({
  directory,
  command: initialCommand,
  resolveCommand,
  onCatalogChange,
  makeClient = options => new ClaudeProcess(options),
  list,
  idleMs = IDLE_MS,
}) {
  let command = initialCommand;
  const lifetime = new AbortController();
  const live = new Map();
  const busy = new Set();
  const fileOf = id => path.join(directory, createHash('sha256').update(id).digest('hex') + '.json');
  const catalogFile = path.join(directory, 'catalog.json');
  const defaultEntry = { id: DEFAULT, name: 'Claude Code 默认模型', provider: CLAUDE_CODE };

  let models = [defaultEntry];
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
    const normalized = Array.isArray(rawCatalog) && rawCatalog[0]?.provider === CLAUDE_CODE
      ? rawCatalog
      : normalizeClaudeModels(rawCatalog);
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
    if (live.get(sessionId) === entry) live.delete(sessionId);
    clearTimeout(entry.timer);
    entry.client.stop();
  }

  async function handleControl(entry, request) {
    const turn = entry.turn;
    if (request?.subtype !== 'can_use_tool') return { behavior: 'deny', message: 'Unsupported control request.' };
    if (!turn || turn.signal.aborted) return { behavior: 'deny', message: 'Cancelled.' };
    const toolName = String(request.tool_name || 'tool');
    const input = request.input && typeof request.input === 'object' ? request.input : {};
    const callId = String(request.tool_use_id || randomUUID());

    if (toolName === 'AskUserQuestion' && Array.isArray(input.questions) && typeof turn.ask === 'function') {
      try {
        const questions = input.questions.map((q, idx) => ({
          id: String(q?.id || q?.header || `q${idx + 1}`),
          header: typeof q?.header === 'string' ? q.header : '',
          question: String(q?.question || ''),
          options: Array.isArray(q?.options)
            ? q.options
              .filter(opt => opt && typeof opt.label === 'string' && opt.label)
              .map(opt => ({ label: opt.label, ...(typeof opt.description === 'string' ? { description: opt.description } : {}) }))
            : [],
          multiSelect: q?.multiSelect === true,
        }));
        const answers = await turn.ask({ id: callId, type: 'toolInput', questions }, turn.signal);
        if (entry.turn !== turn || turn.signal.aborted) return { behavior: 'deny', message: 'Cancelled.' };
        const flat = {};
        for (const q of questions) {
          const val = answers?.[q.id];
          if (Array.isArray(val) && val.length) flat[q.question || q.id] = val.join(', ');
          else if (typeof val === 'string' && val) flat[q.question || q.id] = val;
        }
        return { behavior: 'allow', updatedInput: { ...input, answers: flat } };
      } catch {
        return { behavior: 'deny', message: '用户取消了回答。' };
      }
    }

    const details = describeTool(toolName, input);
    let approved = false;
    try {
      approved = await turn.approve({
        id: callId,
        name: toolName,
        ...(details.command ? { command: details.command } : {}),
        ...(details.path ? { path: details.path } : {}),
        ...(details.change ? { change: details.change } : {}),
      }, turn.signal);
    } catch { /* deny on error */ }
    if (entry.turn !== turn || turn.signal.aborted || approved !== true) {
      return { behavior: 'deny', message: '用户已拒绝此操作。' };
    }
    return { behavior: 'allow', updatedInput: input };
  }

  async function open(sessionId, cwd, targetModel, targetEffort, signal) {
    const bin = ensureCommand(false);
    if (!bin) throw new Error(missingMsg);
    const file = fileOf(sessionId);
    let record;
    try {
      record = JSON.parse(await readFile(file, 'utf8'));
    } catch {
      throw new Error('缺少 Claude Code 会话绑定，请从 ORAC 的新建会话入口创建。');
    }
    if (record.cwd !== cwd || (record.id !== null && !validId(record.id))) {
      throw new Error('Claude Code 会话与当前工作区不匹配，请新建会话。');
    }
    signal.throwIfAborted();
    const targetMode = VALID_MODES.includes(record.mode) ? record.mode : 'default';
    const entry = {
      cwd,
      id: record.id,
      mode: targetMode,
      model: targetModel || DEFAULT,
      effort: targetEffort,
      turn: null,
    };
    const client = makeClient({
      command: bin,
      cwd,
      resumeId: record.id || undefined,
      permissionMode: TO_CLAUDE_MODE[targetMode] || 'default',
      model: entry.model,
      effort: entry.effort,
      onControlRequest: req => handleControl(entry, req),
    });
    entry.client = client;
    live.set(sessionId, entry);
    const cancel = () => client.stop();
    signal.addEventListener('abort', cancel, { once: true });
    try {
      const init = await client.initialize(signal);
      signal.throwIfAborted();
      if (Array.isArray(init?.models) && init.models.length) remember(init.models);
      if (!entry.effort) {
        entry.effort = models.find(m => m.id === entry.model)?.defaultEffort;
      }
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
    if (busy.has(sessionId)) throw new Error('此 Claude Code 会话正在运行，请稍后重试。');
    const signal = AbortSignal.any([input.signal, lifetime.signal]);
    signal.throwIfAborted();
    busy.add(sessionId);

    let entry = live.get(sessionId);
    if (entry) clearTimeout(entry.timer);
    let deadline;
    const abort = () => {
      deadline = setTimeout(() => entry?.client.stop(), 1800);
      deadline.unref?.();
    };
    let keep = false;
    try {
      const cwd = await realpath(workspace);
      if (entry && entry.cwd !== cwd) throw new Error('Claude Code 工作区路径已变化，请新建会话。');
      const modelMeta = models.find(m => m.id === model);
      const effectiveEffort = modelMeta?.efforts?.length
        ? clampEffort(modelMeta.efforts, reasoningEffort, modelMeta.defaultEffort)
        : undefined;

      if (!entry?.client.running) {
        entry = await open(sessionId, cwd, model, effectiveEffort, signal);
      } else {
        // Effort changes on an existing Claude process require a fresh resumed process;
        // model changes can be applied live via set_model control request.
        if (effectiveEffort && effectiveEffort !== entry.effort && entry.id) {
          release(sessionId, entry);
          entry = await open(sessionId, cwd, model, effectiveEffort, signal);
        } else if (model !== entry.model) {
          await entry.client.setModel(model, signal);
          entry.model = model;
        }
      }
      signal.throwIfAborted();
      signal.addEventListener('abort', abort, { once: true });
      entry.turn = { approve, ask, signal };

      const content = [];
      if (text) content.push({ type: 'text', text });
      for (const img of images ?? []) {
        content.push({ type: 'image', source: { type: 'base64', media_type: img.mimeType || 'image/png', data: img.data } });
      }

      let streamedText = false;
      const seenTools = new Map();
      let persistPromise = entry.id !== null ? Promise.resolve() : null;
      const persistId = sid => {
        if (!validId(sid)) return Promise.resolve();
        if (entry.id !== null && entry.id !== sid) {
          return Promise.reject(new Error('Claude Code 返回了不同的会话，已停止发送。'));
        }
        if (!persistPromise) {
          entry.id = sid;
          persistPromise = saveJsonAtomic(fileOf(sessionId), { id: entry.id, cwd, mode: entry.mode });
        }
        return persistPromise;
      };

      let mismatchError = null;
      const result = await entry.client.sendTurn({
        content,
        signal,
        onMessage: msg => {
          if (msg.type === 'system' && msg.subtype === 'init' && typeof msg.session_id === 'string') {
            if (entry.id !== null && msg.session_id !== entry.id) {
              mismatchError = new Error('Claude Code 返回了不同的会话，已停止发送。');
              entry.client.stop();
              return;
            }
            if (!persistPromise) void persistId(msg.session_id).catch(() => {});
          } else if (msg.type === 'stream_event') {
            const ev = msg.event;
            if (ev?.type === 'content_block_delta') {
              if (ev.delta?.type === 'text_delta' && typeof ev.delta.text === 'string' && ev.delta.text) {
                streamedText = true;
                emit({ type: 'text', id: 'claude-msg', text: ev.delta.text });
              } else if (ev.delta?.type === 'thinking_delta' && typeof ev.delta.thinking === 'string' && ev.delta.thinking) {
                emit({ type: 'reasoning', text: ev.delta.thinking });
              }
            }
          } else if (msg.type === 'assistant' && Array.isArray(msg.message?.content)) {
            for (const block of msg.message.content) {
              if (block?.type === 'tool_use' && block.id && !seenTools.has(block.id)) {
                const name = String(block.name || 'tool');
                const details = describeTool(name, block.input);
                seenTools.set(block.id, { name, ...details });
                emit({
                  type: 'tool',
                  id: block.id,
                  name,
                  status: 'running',
                  ...(details.command ? { command: details.command } : {}),
                  ...(details.path ? { path: details.path } : {}),
                  ...(details.change ? { diff: { path: details.path || '', before: details.change.before, after: details.change.after } } : {}),
                });
              } else if (!streamedText && block?.type === 'text' && typeof block.text === 'string' && block.text) {
                streamedText = true;
                emit({ type: 'text', id: msg.message?.id || 'claude-msg', text: block.text, complete: true });
              }
            }
          } else if (msg.type === 'user' && Array.isArray(msg.message?.content)) {
            for (const block of msg.message.content) {
              if (block?.type === 'tool_result' && block.tool_use_id) {
                const prior = seenTools.get(block.tool_use_id);
                const output = extractResultText(block.content);
                emit({
                  type: 'tool',
                  id: block.tool_use_id,
                  name: prior?.name || 'tool',
                  status: block.is_error ? 'failed' : 'completed',
                  ...(prior?.command ? { command: prior.command } : {}),
                  ...(prior?.path ? { path: prior.path } : {}),
                  ...(output ? { output } : {}),
                });
              }
            }
          }
        },
      });
      if (mismatchError) throw mismatchError;
      signal.throwIfAborted();
      if (typeof result?.session_id === 'string') await persistId(result.session_id);
      if (result?.is_error || (result?.subtype && result.subtype !== 'success')) {
        const detail = Array.isArray(result.errors) && result.errors.length
          ? result.errors.join('; ')
          : (typeof result.result === 'string' && result.result ? result.result : `Claude Code 已停止（${result?.subtype || 'error'}）。`);
        throw new Error(detail);
      }
      if (!streamedText && typeof result?.result === 'string' && result.result) {
        emit({ type: 'text', id: 'claude-msg', text: result.result, complete: true });
      }
      if (result?.usage) {
        const u = result.usage;
        const inputTokens = Number(u.input_tokens || 0);
        const outputTokens = Number(u.output_tokens || 0);
        const cacheReadTokens = Number(u.cache_read_input_tokens || 0);
        emit({
          type: 'usage',
          usage: {
            inputTokens,
            outputTokens,
            totalTokens: inputTokens + outputTokens,
            ...(cacheReadTokens > 0 ? { cacheReadTokens } : {}),
          },
        });
      }
      if (result?.modelUsage && typeof result.modelUsage === 'object') {
        const firstUsage = Object.values(result.modelUsage).find(v => typeof v?.contextWindow === 'number' && v.contextWindow > 0);
        if (firstUsage && firstUsage.contextWindow !== contextWindow) {
          contextWindow = firstUsage.contextWindow;
          persistCatalog();
        }
      }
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
    if (!VALID_MODES.includes(mode)) throw new Error('不支持的 Claude Code 模式。');
    const file = fileOf(sessionId);
    let record;
    try {
      record = JSON.parse(await readFile(file, 'utf8'));
    } catch {
      throw new Error('未找到 Claude Code 会话绑定。');
    }
    record.mode = mode;
    await saveJsonAtomic(file, record);
    const entry = live.get(sessionId);
    if (entry) {
      entry.mode = mode;
      if (entry.client.running && !busy.has(sessionId)) {
        await entry.client.setPermissionMode(TO_CLAUDE_MODE[mode] || 'default');
      }
    }
    return { mode };
  }

  async function sessionInfo(sessionId) {
    const entry = live.get(sessionId);
    if (entry) {
      return {
        bound: true,
        mode: entry.mode,
        modes: VALID_MODES,
        currentModel: entry.model || DEFAULT,
        busy: busy.has(sessionId),
      };
    }
    try {
      const record = JSON.parse(await readFile(fileOf(sessionId), 'utf8'));
      return {
        bound: true,
        mode: VALID_MODES.includes(record.mode) ? record.mode : 'default',
        modes: VALID_MODES,
        currentModel: DEFAULT,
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
    provider: CLAUDE_CODE,
    name: NAME,
    errorCode: 'CLAUDE_CODE_ERROR',
    bind, run, setMode, sessionInfo, pruneBindings,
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
      return {
        available: !!bin,
        models: models.map(m => ({
          id: m.id,
          name: m.name,
          ...(m.efforts?.length ? { efforts: m.efforts, defaultEffort: m.defaultEffort } : {}),
        })),
        error,
        cached: Date.now() < freshUntil,
      };
    },
    status() {
      return { available: !!command, models: models.filter(m => m.id !== DEFAULT).length };
    },
    async model({ model = DEFAULT }) {
      const bin = ensureCommand(true);
      if (!bin) throw new Error(missingMsg);
      if (!models.some(m => m.id === model)) await refresh().catch(() => {});
      if (!validId(model)) throw new Error('请选择可用的 Claude Code 模型。');
      const found = models.find(m => m.id === model);
      return {
        model,
        ...(found?.defaultEffort ? { reasoningEffort: found.defaultEffort } : {}),
      };
    },
    async listModels() {
      if (!ensureCommand(false)) return [];
      return models.map(m => toResolvedModel(m, contextWindow));
    },
    async resolveModel(_provider, id) {
      if (!validId(id)) throw new Error('无效的 Claude Code 模型。');
      const found = models.find(m => m.id === id);
      return toResolvedModel(found ?? { id, name: id, provider: CLAUDE_CODE }, contextWindow);
    },
    signal: lifetime.signal,
    dispose() {
      lifetime.abort();
      for (const [id, entry] of live) release(id, entry);
    },
  };
}

export function registerClaudeCode(ctx, config = {}, extra = {}) {
  const resolveCommand = () => findClaudeCode(config.claudeCodeCommand);
  const route = createClaudeCode({
    directory: path.join(ctx.profileContext.dir, 'dsh-orac', 'claude-code'),
    command: resolveCommand(),
    resolveCommand,
    onCatalogChange: () => { try { ctx.emit?.('llm/adapters-updated'); } catch { /* ignore */ } },
  });
  ctx.effect(() => () => route.dispose());
  ctx.llm.registerAdapter([CLAUDE_CODE], createAgentAdapter(ctx, route.signal, route, extra));
  registerPicker(ctx, {
    path: 'claude-code',
    provider: CLAUDE_CODE,
    name: NAME,
    describe: route.describe,
    model: route.model,
    prepare: route.bind,
  });
  return route;
}

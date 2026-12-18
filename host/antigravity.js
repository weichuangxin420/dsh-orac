import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { mkdir, readdir, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';

import { AcpClient } from './acp.js';
import { findExecutable, saveJsonAtomic } from './cli-utils.js';
import { antigravityLimits } from './quota.js';
import { ANTIGRAVITY, createAgentAdapter, registerPicker } from './route.js';
import { TurnParser, usageOf } from './turns.js';

const execute = promisify(execFile);
const DEFAULT = 'agy-default';
const NAME = 'Antigravity CLI';
const CACHE_MS = 15 * 60_000;
const IDLE_MS = 5 * 60_000;
const EFFORT_ORDER = ['low', 'medium', 'high', 'xhigh', 'max'];
const VALID_MODES = ['default', 'plan', 'accept-edits', 'auto'];
const validId = id => typeof id === 'string' && /^[a-zA-Z0-9][a-zA-Z0-9._:/-]{0,199}$/u.test(id);
const missing = '未找到 Antigravity CLI，请安装 agy 或设置 antigravityCommand。';

const EFFORT_LABELS = { low: 'Low', medium: 'Medium', high: 'High', xhigh: 'XHigh', max: 'Max' };

export function findAntigravity(configured) {
  return findExecutable(configured, [process.platform === 'win32' ? 'agy.exe' : 'agy'], { includeNvm: false });
}

/**
 * Group flat Antigravity model IDs (e.g. `gemini-4-neon-high` / `Gemini 4 Neon (High)`)
 * into clean base models with `efforts` and exact variant lookup while keeping standalone
 * models intact.
 */
export function groupModels(rawModels) {
  const groups = new Map();
  const ordered = [];

  for (const raw of rawModels) {
    const id = raw?.id ?? raw?.modelId;
    const name = (raw?.name || id || '').trim();
    if (!validId(id)) continue;
    if (Array.isArray(raw.efforts) && raw.efforts.length > 0 && raw.variants && typeof raw.variants === 'object') {
      if (groups.has(id)) continue;
      const entry = {
        id,
        name,
        provider: ANTIGRAVITY,
        inputModalities: ['text', 'image'],
        efforts: [...raw.efforts],
        defaultEffort: raw.defaultEffort,
        variants: { ...raw.variants },
      };
      groups.set(id, entry);
      ordered.push(entry);
      continue;
    }
    const idMatch = id.match(/^(.+)-(low|medium|high|xhigh|max)$/iu);
    const labelMatch = name.match(/^(.+?)\s*\((low|medium|high|xhigh|extra|max)\)$/iu);
    if (idMatch && labelMatch) {
      const baseId = idMatch[1];
      const effort = idMatch[2].toLowerCase();
      const baseName = labelMatch[1].trim();
      let entry = groups.get(baseId);
      if (!entry) {
        entry = {
          id: baseId,
          name: baseName,
          provider: ANTIGRAVITY,
          inputModalities: ['text', 'image'],
          efforts: [],
          defaultEffort: effort,
          variants: {},
        };
        groups.set(baseId, entry);
        ordered.push(entry);
      }
      if (!entry.efforts.includes(effort)) entry.efforts.push(effort);
      entry.variants[effort] = id;
    } else {
      if (groups.has(id)) continue;
      const entry = {
        id,
        name,
        provider: ANTIGRAVITY,
        inputModalities: ['text', 'image'],
        efforts: [],
        variants: {},
      };
      groups.set(id, entry);
      ordered.push(entry);
    }
  }

  for (const entry of ordered) {
    if (entry.efforts.length > 0) {
      entry.efforts.sort((a, b) => EFFORT_ORDER.indexOf(a) - EFFORT_ORDER.indexOf(b));
      if (!entry.efforts.includes(entry.defaultEffort)) entry.defaultEffort = entry.efforts[0];
    }
  }
  return ordered;
}

export function normalizeEffort(effort) {
  if (typeof effort !== 'string') return undefined;
  const lower = effort.toLowerCase();
  if (lower === 'off' || lower === 'minimal') return 'low';
  if (lower === 'extra') return 'xhigh';
  return EFFORT_ORDER.includes(lower) ? lower : undefined;
}

export function clampEffort(efforts, wanted, fallback) {
  if (!Array.isArray(efforts) || efforts.length === 0) return undefined;
  const norm = normalizeEffort(wanted);
  if (norm) {
    if (efforts.includes(norm)) return norm;
    const idx = EFFORT_ORDER.indexOf(norm);
    for (let i = idx - 1; i >= 0; i -= 1) {
      if (efforts.includes(EFFORT_ORDER[i])) return EFFORT_ORDER[i];
    }
    for (let i = idx + 1; i < EFFORT_ORDER.length; i += 1) {
      if (efforts.includes(EFFORT_ORDER[i])) return EFFORT_ORDER[i];
    }
  }
  const fb = normalizeEffort(fallback);
  if (fb && efforts.includes(fb)) return fb;
  return efforts[0];
}

function failure(error) {
  const text = [error?.message, error?.stderr].filter(Boolean).join('\n');
  if (error?.code === -32000 || /authentication required|not logged in|please sign in|sign in to/i.test(text)) {
    return new Error('Antigravity 需要登录，请在终端运行 agy login 后重试。');
  }
  if (error?.code === -32002) return new Error('Antigravity 无法恢复原会话，请从 ORAC 新建会话。');
  if (/failed to (?:read|load) session/i.test(text)) {
    return new Error('Antigravity 读取原会话失败。请检查 CLI 登录状态与会话存档后重试。');
  }
  if (error?.code === 'ENOENT') return new Error(missing);
  return error instanceof Error ? error : new Error(String(error));
}

function modelInfo(id, name, extra = {}) {
  return {
    id,
    name,
    provider: ANTIGRAVITY,
    inputModalities: ['text', 'image'],
    ...(extra.efforts?.length ? { efforts: extra.efforts, defaultEffort: extra.defaultEffort, variants: extra.variants } : {}),
  };
}

function toResolvedModel(entry, contextWindow) {
  return {
    provider: ANTIGRAVITY,
    id: entry.id,
    name: entry.name,
    inputModalities: ['text', 'image'],
    ...(typeof contextWindow === 'number' && contextWindow > 0 ? { context: { contextWindow } } : {}),
    ...(entry.efforts?.length ? {
      reasoning: {
        efforts: entry.efforts.map(value => ({ id: value, name: EFFORT_LABELS[value] || value })),
        ...(entry.defaultEffort ? { defaultEffort: entry.defaultEffort } : {}),
      },
    } : {}),
  };
}

// Every agy one-shot command boots the language server, refreshes the account
// and fetches remote flags before it prints anything. On a cold account that
// takes 10–15s, so `models` and `usage` get a wider budget than a normal CLI call.
export const CLI_TIMEOUTS = Object.freeze({ default: 15_000, catalog: 30_000, quota: 45_000 });

async function cliOutput(command, args, signal, timeoutMs = CLI_TIMEOUTS.default) {
  const task = execute(command, args, {
    signal, timeout: timeoutMs, windowsHide: true, cwd: os.homedir(), maxBuffer: 512 * 1024,
    env: { ...process.env, PATH: [path.dirname(command), process.env.PATH].filter(Boolean).join(path.delimiter) },
  });
  task.child.stdin?.on('error', () => {});
  task.child.stdin?.end();
  return (await task).stdout;
}

function quotaFailure(cause) {
  // A successful agy startup can log "not logged in" before the account
  // finishes loading. Ignore those logs, and expose only a reason code.
  if (cause?.code === 'ENOENT' || cause?.message === missing) return 'missing';
  if (cause?.code === 'ETIMEDOUT' || (cause?.killed && cause?.signal === 'SIGTERM')) return 'timeout';
  if (cause?.killed || cause?.signal || cause?.code === 'ABORT_ERR') return 'unavailable';
  let message = cause?.response;
  if (cause?.stdout) {
    try { message = JSON.parse(cause.stdout)?.response; } catch { /* not JSON */ }
  }
  const text = String(message || cause?.stderr || cause?.message || '').split(/\r?\n/u)
    .filter(line => !/^[IWEF]\d{4}\s/u.test(line)).join(' ');
  if (/timed? ?out|deadline exceeded/i.test(text)) return 'timeout';
  if (/not logged in|sign in|authentication required|agy login/i.test(text)) return 'login';
  if (/unknown (?:command|subcommand|flag)|flag provided but not defined/i.test(text)) return 'unsupported';
  return 'unavailable';
}

// agy models uses the same full model IDs (including reasoning level) as
// session/set_model. No temporary conversation is needed to list them.
async function discover(command, signal) {
  const stdout = await cliOutput(command, ['models'], signal, CLI_TIMEOUTS.catalog);
  const models = [];
  for (const line of stdout.split(/\r?\n/u)) {
    const [id, label] = line.trim().split('\t');
    if (validId(id) && label?.trim()) models.push({ id, name: label.trim() });
  }
  if (!models.length) throw new Error('Antigravity 未返回可用模型。');
  return groupModels(models);
}

const cancelled = () => ({ outcome: { outcome: 'cancelled' } });

async function permission(entry, method, params) {
  const turn = entry.turn;
  if (method !== 'session/request_permission') throw new Error('Unsupported ACP method: ' + method);
  if (!turn || turn.signal.aborted || params?.sessionId !== entry.id) return cancelled();
  const options = Array.isArray(params.options) ? params.options : [];
  const once = kind => options.find(item => item?.kind === kind && typeof item.optionId === 'string');
  const allow = once('allow_once');
  const deny = once('reject_once');
  const call = params.toolCall ?? {};
  const diff = call.content?.find(item => item?.type === 'diff');
  const command = call.rawInput?.command ?? call.rawInput?.CommandLine ?? call.rawInput?.commandLine;
  const targetPath = diff?.path ?? call.locations?.[0]?.path ?? call.rawInput?.path ?? call.rawInput?.file_path;
  let approved = false;
  if (allow && call.toolCallId && call.title) {
    try {
      approved = await turn.approve({
        id: call.toolCallId,
        name: call.title,
        command: typeof command === 'string' && command !== call.title ? command : undefined,
        path: typeof targetPath === 'string' ? targetPath : undefined,
        change: diff ? { before: diff.oldText, after: diff.newText } : undefined,
      }, turn.signal);
    } catch { /* Missing or failing answerers never grant permission. */ }
  }
  if (entry.turn !== turn || turn.signal.aborted) return cancelled();
  const choice = approved === true ? allow : deny;
  return choice ? { outcome: { outcome: 'selected', optionId: choice.optionId } } : cancelled();
}

function extractOutput(update) {
  const parts = [];
  if (Array.isArray(update.content)) {
    for (const item of update.content) {
      if (!item || typeof item !== 'object') continue;
      if (item.type === 'content' && typeof item.content?.text === 'string') parts.push(item.content.text);
      else if (typeof item.text === 'string') parts.push(item.text);
    }
  }
  if (typeof update.rawOutput === 'string' && update.rawOutput.trim()) parts.push(update.rawOutput);
  else if (update.rawOutput && typeof update.rawOutput === 'object') {
    if (typeof update.rawOutput.output === 'string') parts.push(update.rawOutput.output);
    else if (typeof update.rawOutput.stdout === 'string') parts.push(update.rawOutput.stdout);
  }
  const text = parts.filter(Boolean).join('\n').trim();
  return text || undefined;
}

function updates(emit, onMeta) {
  const tools = new Map();
  const states = { pending: 'queued', in_progress: 'running', completed: 'completed', failed: 'failed' };
  return update => {
    if (update.sessionUpdate === 'agent_message_chunk' && typeof update.content?.text === 'string') {
      emit({ type: 'text', id: update.messageId ?? 'answer', text: update.content.text });
    } else if (update.sessionUpdate === 'agent_thought_chunk' && typeof update.content?.text === 'string' && update.content.text) {
      emit({ type: 'reasoning', text: update.content.text });
    } else if (update.sessionUpdate === 'usage_update') {
      if (typeof update.size === 'number' && Number.isFinite(update.size) && update.size > 0) {
        onMeta?.({ contextWindow: Math.round(update.size) });
      }
    } else if (update.sessionUpdate === 'session_info_update') {
      if (typeof update.title === 'string' && update.title.trim()) {
        emit({ type: 'title', title: update.title.trim() });
      }
    } else if (['tool_call', 'tool_call_update'].includes(update.sessionUpdate)) {
      const id = update.toolCallId;
      const previous = tools.get(id);
      const name = update.title || previous?.name || update.kind || 'Antigravity';
      const status = states[update.status] ?? previous?.status ?? 'running';
      const rawCommand = update.rawInput?.command ?? update.rawInput?.CommandLine ?? update.rawInput?.commandLine;
      const command = typeof rawCommand === 'string' ? rawCommand : previous?.command;
      const diffItem = Array.isArray(update.content) ? update.content.find(item => item?.type === 'diff') : undefined;
      const locPath = diffItem?.path ?? update.locations?.[0]?.path ?? update.rawInput?.path ?? update.rawInput?.file_path;
      const targetPath = typeof locPath === 'string' ? locPath : previous?.path;
      const output = extractOutput(update) ?? previous?.output;
      const diff = diffItem
        ? { path: diffItem.path || targetPath || '', before: diffItem.oldText, after: diffItem.newText }
        : previous?.diff;
      const statusChanged = status !== previous?.status;
      const enriched = Boolean(diffItem || output !== previous?.output || targetPath !== previous?.path || command !== previous?.command);
      tools.set(id, { name, status, command, path: targetPath, output, diff });
      if (statusChanged || enriched) {
        emit({
          type: 'tool',
          id,
          name,
          status,
          ...(statusChanged ? {} : { statusChanged: false }),
          ...(update.kind ? { kind: update.kind } : {}),
          ...(command ? { command } : {}),
          ...(targetPath ? { path: targetPath } : {}),
          ...(output ? { output } : {}),
          ...(diff ? { diff } : {}),
        });
      }
    }
  };
}

/** One ACP child per active DSH session. Only IDs, workspace bindings, modes and model catalog are durable. */
export function createAntigravity({
  directory,
  command: initialCommand,
  resolveCommand,
  onCatalogChange,
  makeClient = options => new AcpClient(options),
  list = discover,
  usage = async (bin, signal) => JSON.parse(await cliOutput(bin, ['usage', '--json'], signal, CLI_TIMEOUTS.quota)),
  onQuotaChange,
  idleMs = IDLE_MS,
}) {
  let command = initialCommand;
  const lifetime = new AbortController();
  const live = new Map();
  const busy = new Set();
  const fileOf = id => path.join(directory, createHash('sha256').update(id).digest('hex') + '.json');
  const catalogFile = path.join(directory, 'catalog.json');
  const defaultModel = modelInfo(DEFAULT, 'Antigravity CLI 默认模型');

  let models = [defaultModel];
  let freshUntil = 0;
  let contextWindow = 0;
  let lastSavedCatalog = '';
  let refreshing;
  let quota;
  let readingQuota;
  let quotaFreshUntil = 0;

  // Hydrate persisted model catalog synchronously on startup so restarted DSH
  // sessions see the full model list immediately without spawning the CLI.
  try {
    const rawCatalog = readFileSync(catalogFile, 'utf8');
    const saved = JSON.parse(rawCatalog);
    if (Array.isArray(saved?.models) && saved.models.length > 0) {
      models = [defaultModel, ...saved.models];
      if (typeof saved.fetchedAt === 'number' && Date.now() - saved.fetchedAt < CACHE_MS) {
        freshUntil = saved.fetchedAt + CACHE_MS;
      }
      if (typeof saved.contextWindow === 'number' && saved.contextWindow > 0) {
        contextWindow = saved.contextWindow;
      }
      lastSavedCatalog = JSON.stringify({ models: saved.models, contextWindow });
    }
  } catch {
    // No persisted catalog yet.
  }

  let catalogSaving = Promise.resolve();
  function persistCatalog() {
    if (lifetime.signal.aborted) return;
    const discovered = models.filter(m => m.id !== DEFAULT);
    if (!discovered.length) return;
    const fingerprint = JSON.stringify({ models: discovered, contextWindow });
    if (fingerprint === lastSavedCatalog) return;
    lastSavedCatalog = fingerprint;
    const payload = {
      models: discovered,
      fetchedAt: Date.now(),
      ...(contextWindow > 0 ? { contextWindow } : {}),
    };
    catalogSaving = catalogSaving.then(() => saveJsonAtomic(catalogFile, payload)).catch(() => {});
  }

  function remember(catalog) {
    const grouped = groupModels(catalog);
    if (!grouped.length) return;
    const prevKey = JSON.stringify(models.slice(1));
    models = [defaultModel, ...grouped];
    freshUntil = Date.now() + CACHE_MS;
    persistCatalog();
    if (JSON.stringify(grouped) !== prevKey) {
      try { onCatalogChange?.(); } catch { /* ignore */ }
    }
  }

  function ensureCommand(reprobe = false) {
    if (!command && reprobe && typeof resolveCommand === 'function') {
      command = resolveCommand();
    }
    return command;
  }

  async function refresh(force = false) {
    const bin = ensureCommand(force);
    if (!bin) throw new Error(missing);
    if (!force && Date.now() < freshUntil) return;
    if (force) freshUntil = 0;
    refreshing ??= list(bin, lifetime.signal).then(remember).finally(() => { refreshing = undefined; });
    await refreshing;
  }

  // The CLI account owns the quota. A session must be bound before it can
  // request a read, but simultaneous requests share one short-lived process.
  async function refreshQuota(sessionId, manual = true) {
    if (!await sessionInfo(sessionId)) throw new Error('未找到 Antigravity 会话绑定。');
    lifetime.signal.throwIfAborted();
    if (readingQuota) return readingQuota;
    if (!manual && Date.now() < quotaFreshUntil) return !!quota?.groups.length;
    readingQuota = (async () => {
      let groups = [];
      let error;
      try {
        const bin = ensureCommand(true);
        if (!bin) throw new Error(missing);
        const response = await usage(bin, lifetime.signal);
        groups = antigravityLimits(response);
        if (!groups.length) error = response?.status === 'SUCCESS' ? 'unavailable' : quotaFailure(response);
      } catch (cause) {
        error = quotaFailure(cause);
      }
      if (lifetime.signal.aborted) return false;
      const readAt = Date.now();
      quota = { groups, readAt, error };
      quotaFreshUntil = readAt + (error ? 15_000 : 60_000);
      for (const group of groups) {
        quotaFreshUntil = Math.min(quotaFreshUntil, group.primary?.resetsAt ?? Infinity, group.secondary?.resetsAt ?? Infinity);
      }
      onQuotaChange?.();
      return !error;
    })().finally(() => { readingQuota = undefined; });
    return readingQuota;
  }

  function findModelEntry(id) {
    const direct = models.find(m => m.id === id);
    if (direct) return { entry: direct, effortFromId: undefined };
    for (const m of models) {
      if (!m.variants) continue;
      for (const [effort, fullId] of Object.entries(m.variants)) {
        if (fullId === id) return { entry: m, effortFromId: effort };
      }
    }
    return { entry: undefined, effortFromId: undefined };
  }

  function resolveVariantId(model, reasoningEffort, entry) {
    const wantedEffort = normalizeEffort(reasoningEffort);
    if (model === DEFAULT) {
      const baseDefault = entry.available?.length && entry.defaultModel && !entry.available.some(m => m.id === entry.defaultModel)
        ? entry.current
        : entry.defaultModel;
      if (!baseDefault) return undefined;
      if (wantedEffort) {
        const { entry: group } = findModelEntry(baseDefault);
        const clamped = clampEffort(group?.efforts, wantedEffort, group?.defaultEffort);
        if (clamped && group?.variants?.[clamped]) return group.variants[clamped];
      }
      return baseDefault;
    }

    const { entry: group, effortFromId } = findModelEntry(model);
    if (group && group.id !== DEFAULT) {
      if (group.efforts?.length) {
        const clamped = clampEffort(group.efforts, wantedEffort ?? effortFromId, group.defaultEffort);
        if (clamped && group.variants?.[clamped]) return group.variants[clamped];
      } else {
        return group.id;
      }
    }
    return model;
  }

  async function bind({ sessionId, workspace, mode = 'default' }) {
    const bin = ensureCommand(true);
    if (!bin) throw new Error(missing);
    const chosenMode = VALID_MODES.includes(mode) ? mode : 'default';
    const cwd = await realpath(workspace);
    await mkdir(directory, { recursive: true, mode: 0o700 });
    await writeFile(fileOf(sessionId), JSON.stringify({ cwd, id: null, mode: chosenMode }), { flag: 'wx', mode: 0o600 });
  }

  async function bindExisting({ sessionId, agySessionId, workspace, defaultModel: savedDefault, mode = 'default' }) {
    const bin = ensureCommand(true);
    if (!bin) throw new Error(missing);
    if (!validId(agySessionId)) throw new Error('无效的 Antigravity 会话 ID。');
    const chosenMode = VALID_MODES.includes(mode) ? mode : 'default';
    const cwd = await realpath(workspace);
    await mkdir(directory, { recursive: true, mode: 0o700 });
    await saveJsonAtomic(fileOf(sessionId), {
      id: agySessionId,
      cwd,
      ...(savedDefault ? { defaultModel: savedDefault } : {}),
      mode: chosenMode,
    });
  }

  function release(sessionId, entry, { graceful = false } = {}) {
    if (!entry) return;
    if (live.get(sessionId) === entry) live.delete(sessionId);
    clearTimeout(entry.timer);
    if (graceful && entry.id && entry.client.running && typeof entry.client.closeSession === 'function') {
      void Promise.race([
        entry.client.closeSession(entry.id),
        new Promise(resolve => { const t = setTimeout(resolve, 1500); t.unref?.(); }),
      ]).catch(() => {}).finally(() => { entry.client.stop(); });
      return;
    }
    entry.client.stop();
  }

  async function open(sessionId, cwd, signal) {
    const bin = ensureCommand(false);
    if (!bin) throw new Error(missing);
    const file = fileOf(sessionId);
    let record;
    try {
      record = JSON.parse(await readFile(file, 'utf8'));
    } catch {
      throw new Error('缺少 Antigravity 会话绑定，请从 ORAC 的新建会话入口创建。');
    }
    if (record.cwd !== cwd || (record.id !== null && !validId(record.id))) {
      throw new Error('Antigravity 会话与当前工作区不匹配，请新建会话。');
    }
    signal.throwIfAborted();
    const targetMode = VALID_MODES.includes(record.mode) ? record.mode : 'default';
    const entry = { cwd, id: record.id, defaultModel: record.defaultModel, mode: targetMode, availableModes: VALID_MODES };
    const client = makeClient({
      name: 'agy', command: bin, arguments: ['acp'], cwd,
      onRequest: (method, params) => permission(entry, method, params),
    });
    entry.client = client;
    live.set(sessionId, entry);
    const cancel = () => client.stop();
    signal.addEventListener('abort', cancel, { once: true });
    try {
      const info = await client.initialize();
      signal.throwIfAborted();
      const params = { sessionId: entry.id, cwd };
      let response;
      if (entry.id === null) response = await client.newSession({ cwd });
      else {
        // agy may direct the client to session/load for an older saved
        // conversation. Discard the replay: DSH already has that history.
        const caps = info?.agentCapabilities;
        if (caps?.sessionCapabilities?.resume) {
          try {
            response = await client.resumeSession(params);
          } catch (error) {
            if (!caps.loadSession || (error.code !== -32601 && !/session\/load/i.test(error.message))) throw error;
          }
        }
        if (!response) response = await client.loadSession(params, () => {});
      }
      if (entry.id === null) {
        if (!validId(response.sessionId)) throw new Error('Antigravity 未返回有效的会话 ID。');
        entry.id = response.sessionId;
        entry.defaultModel = response.models?.currentModelId;
        await saveJsonAtomic(file, { id: entry.id, cwd, defaultModel: entry.defaultModel, mode: entry.mode });
      } else if (response.sessionId && response.sessionId !== entry.id) {
        throw new Error('Antigravity 返回了不同的会话，已停止发送。');
      }
      entry.images = info?.agentCapabilities?.promptCapabilities?.image === true;
      entry.current = response.models?.currentModelId;
      entry.available = response.models?.availableModels?.filter(m => validId(m.modelId))
        .map(m => ({ id: m.modelId, name: m.name || m.modelId }));
      if (entry.available?.length) remember(entry.available);
      const modeOption = response.configOptions?.find(opt => opt.id === 'mode');
      if (Array.isArray(modeOption?.options) && modeOption.options.length > 0) {
        entry.availableModes = modeOption.options.map(o => o.value).filter(v => typeof v === 'string');
      }
      if (response.modes?.currentModeId && response.modes.currentModeId !== entry.mode) {
        await client.setMode(entry.id, entry.mode);
      }
      return entry;
    } catch (error) {
      release(sessionId, entry);
      throw error;
    } finally {
      signal.removeEventListener('abort', cancel);
    }
  }

  async function run(input, { emit, approve }) {
    const { sessionId, workspace, model, reasoningEffort, text, images } = input;
    const bin = ensureCommand(false);
    if (!bin) throw new Error(missing);
    if (busy.has(sessionId)) throw new Error('此 Antigravity 会话正在运行，请稍后重试。');
    const signal = AbortSignal.any([input.signal, lifetime.signal]);
    signal.throwIfAborted();
    busy.add(sessionId);
    let entry = live.get(sessionId);
    if (entry) clearTimeout(entry.timer);
    let deadline;
    const abort = () => {
      // ACP receives session/cancel from prompt(). Retire only this child's
      // process if it fails to acknowledge cancellation.
      deadline = setTimeout(() => entry.client.stop(), 1800);
      deadline.unref?.();
    };
    let keep = false;
    try {
      const cwd = await realpath(workspace);
      if (entry && entry.cwd !== cwd) throw new Error('Antigravity 工作区路径已变化，请新建会话。');
      if (!entry?.client.running) entry = await open(sessionId, cwd, signal);
      signal.throwIfAborted();
      signal.addEventListener('abort', abort, { once: true });
      if (images.length && !entry.images) throw new Error('当前 Antigravity CLI 不支持图片。');

      const selected = resolveVariantId(model, reasoningEffort, entry);
      if (selected && selected !== entry.current) {
        if (entry.available?.length && !entry.available.some(m => m.id === selected)) {
          throw new Error('该 Antigravity 模型已不可用，请重新选择模型。');
        }
        await entry.client.setModel(entry.id, selected);
        entry.current = selected;
      }
      signal.throwIfAborted();
      entry.turn = { approve, signal };
      const result = await entry.client.prompt({
        sessionId: entry.id,
        signal,
        onUpdate: updates(emit, meta => {
          if (meta.contextWindow && meta.contextWindow !== contextWindow) {
            contextWindow = meta.contextWindow;
            persistCatalog();
          }
        }),
        blocks: [...(text ? [{ type: 'text', text }] : []), ...images],
      });
      signal.throwIfAborted();
      if (result?.stopReason && result.stopReason !== 'end_turn') {
        throw new Error('Antigravity 已停止回复（' + result.stopReason + '）。');
      }
      if (result?.usage) emit({ type: 'usage', usage: usageOf(result.usage) });
      keep = true;
    } catch (error) {
      throw failure(error);
    } finally {
      signal.removeEventListener('abort', abort);
      clearTimeout(deadline);
      busy.delete(sessionId);
      quotaFreshUntil = 0;
      if (entry) {
        entry.turn = null;
        if (!keep || signal.aborted) release(sessionId, entry);
        else {
          entry.timer = setTimeout(() => release(sessionId, entry, { graceful: true }), idleMs);
          entry.timer.unref?.();
        }
      }
    }
  }

  async function setMode(sessionId, mode) {
    if (!VALID_MODES.includes(mode)) throw new Error('不支持的 Antigravity 模式。');
    const file = fileOf(sessionId);
    let record;
    try {
      record = JSON.parse(await readFile(file, 'utf8'));
    } catch {
      throw new Error('未找到 Antigravity 会话绑定。');
    }
    record.mode = mode;
    await saveJsonAtomic(file, record);
    const entry = live.get(sessionId);
    if (entry) {
      entry.mode = mode;
      if (entry.id && entry.client.running && !busy.has(sessionId)) {
        await entry.client.setMode(entry.id, mode);
      }
    }
    return { mode };
  }

  async function sessionInfo(sessionId) {
    const entry = live.get(sessionId);
    if (entry) {
      return {
        bound: true,
        quota,
        mode: entry.mode,
        modes: entry.availableModes || VALID_MODES,
        currentModel: entry.current || entry.defaultModel || DEFAULT,
        busy: busy.has(sessionId),
      };
    }
    try {
      const record = JSON.parse(await readFile(fileOf(sessionId), 'utf8'));
      return {
        bound: true,
        quota,
        mode: VALID_MODES.includes(record.mode) ? record.mode : 'default',
        modes: VALID_MODES,
        currentModel: record.defaultModel || DEFAULT,
        busy: false,
      };
    } catch {
      return null;
    }
  }

  async function listHistory(workspace) {
    const bin = ensureCommand(false);
    if (!bin) throw new Error(missing);
    const cwd = await realpath(workspace);
    const client = makeClient({ name: 'agy-list', command: bin, arguments: ['acp'], cwd });
    try {
      await client.initialize();
      const listed = await client.listSessions({ cwd });
      const raw = Array.isArray(listed?.sessions) ? listed.sessions : [];
      const matches = [];
      for (const item of raw) {
        if (!validId(item?.sessionId)) continue;
        if (typeof item.cwd === 'string' && item.cwd.trim()) {
          const itemCwd = await realpath(item.cwd).catch(() => path.resolve(item.cwd));
          if (itemCwd !== cwd) continue;
        }
        matches.push({
          sessionId: item.sessionId,
          title: typeof item.title === 'string' && item.title.trim() ? item.title.trim() : item.sessionId.slice(0, 8),
          cwd,
          updatedAt: item.updatedAt ?? item.lastModified ?? null,
        });
      }
      return matches;
    } catch (error) {
      throw failure(error);
    } finally {
      client.stop();
    }
  }

  async function loadHistory(agySessionId, workspace) {
    const bin = ensureCommand(false);
    if (!bin) throw new Error(missing);
    if (!validId(agySessionId)) throw new Error('无效的 Antigravity 会话 ID。');
    const cwd = await realpath(workspace);
    const client = makeClient({ name: 'agy-load', command: bin, arguments: ['acp'], cwd });
    const parser = new TurnParser();
    try {
      await client.initialize();
      const response = await client.loadSession({ sessionId: agySessionId, cwd }, update => {
        parser.push(update);
      });
      parser.finish();
      return {
        turns: parser.turns,
        defaultModel: response?.models?.currentModelId,
        cwd,
      };
    } catch (error) {
      throw failure(error);
    } finally {
      client.stop();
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
    } catch {
      // Directory may not exist yet.
    }
    return removed;
  }

  return {
    provider: ANTIGRAVITY, name: NAME, errorCode: 'ANTIGRAVITY_ERROR',
    bind, bindExisting, run, setMode, sessionInfo, refreshQuota, listHistory, loadHistory, pruneBindings,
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
      return { available: !!command, models: Math.max(0, models.length - 1) };
    },
    async model({ model = DEFAULT }) {
      const bin = ensureCommand(true);
      if (!bin) throw new Error(missing);
      if (!findModelEntry(model).entry) await refresh();
      if (!findModelEntry(model).entry) throw new Error('请选择可用的 Antigravity 模型。');
      return model;
    },
    async listModels() {
      const bin = ensureCommand(false);
      if (!bin) return [];
      return models.map(m => toResolvedModel(m, contextWindow));
    },
    async resolveModel(_provider, id) {
      // After a restart DSH can restore a saved selection before model discovery.
      // The live ACP session confirms availability before receiving user input.
      if (!validId(id)) throw new Error('无效的 Antigravity 模型。');
      const { entry } = findModelEntry(id);
      if (entry) return toResolvedModel({ ...entry, id }, contextWindow);
      return toResolvedModel(modelInfo(id, id), contextWindow);
    },
    signal: lifetime.signal,
    dispose() {
      lifetime.abort();
      for (const [id, entry] of live) release(id, entry);
    },
  };
}

export function registerAntigravity(ctx, config = {}, extra = {}) {
  const resolveCommand = () => findAntigravity(config.antigravityCommand);
  const route = createAntigravity({
    directory: path.join(ctx.profileContext.dir, 'dsh-orac', 'antigravity'),
    command: resolveCommand(),
    resolveCommand,
    onQuotaChange: () => extra.activity?.notifyAll?.({ antigravity: true }),
    onCatalogChange: () => { try { ctx.emit?.('llm/adapters-updated'); } catch { /* ignore */ } },
  });
  ctx.effect(() => () => route.dispose());
  ctx.llm.registerAdapter([ANTIGRAVITY], createAgentAdapter(ctx, route.signal, route, extra));
  registerPicker(ctx, {
    path: 'antigravity', provider: ANTIGRAVITY, name: NAME,
    describe: route.describe, model: route.model, prepare: route.bind,
  });
  return route;
}

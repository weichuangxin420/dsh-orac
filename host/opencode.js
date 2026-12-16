/**
 * Built-in OpenCode agent route for ORAC.
 *
 * Talks to `opencode acp` over stdio through the shared ACP client. OpenCode
 * exposes its model catalog, per-model reasoning variants and session modes as
 * ACP session config options (not the legacy `models.availableModels` surface),
 * so this route reads and writes them with `session/set_config_option`.
 */

import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { mkdir, readdir, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

import { AcpClient } from './acp.js';
import { findExecutable, saveJsonAtomic } from './cli-utils.js';
import { OPENCODE, createAgentAdapter, registerPicker } from './route.js';
import { usageOf } from './turns.js';

const NAME = 'OpenCode';
const DESCRIPTION = '使用本机 OpenCode（opencode-go 等模型），在当前工作区调用工具。';
const DEFAULT_MODEL = 'opencode-default';
const IDLE_MS = 5 * 60_000;
const CACHE_MS = 15 * 60_000;
const VALID_ID = /^[a-zA-Z0-9][a-zA-Z0-9._:/-]{0,199}$/u;
const EFFORT_LABELS = {
  none: 'None', minimal: 'Minimal', low: 'Low', medium: 'Medium', high: 'High',
  xhigh: 'XHigh', max: 'Max', thinking: 'Thinking', default: 'Default',
};
const cancelled = () => ({ outcome: { outcome: 'cancelled' } });

export { OPENCODE };

function optionEntries(option) {
  if (!Array.isArray(option?.options)) return [];
  return option.options
    .filter(item => item && typeof item.value === 'string' && item.value.length > 0)
    .map(item => ({ value: item.value, name: typeof item.name === 'string' && item.name ? item.name : item.value }));
}

/**
 * Read the OpenCode-owned `configOptions` array of a `session/new`,
 * `session/resume` or `session/set_config_option` response.
 */
export function parseConfigOptions(options) {
  const list = Array.isArray(options) ? options.filter(item => item && typeof item === 'object') : [];
  const pick = (id, category) => list.find(item => item.id === id) ?? list.find(item => item.category === category);
  const model = pick('model', 'model');
  const effort = pick('effort', 'thought_level');
  const mode = pick('mode', 'mode');
  return {
    models: optionEntries(model).map(entry => ({ id: entry.value, name: entry.name })),
    model: typeof model?.currentValue === 'string' ? model.currentValue : undefined,
    efforts: optionEntries(effort).map(entry => entry.value),
    effort: typeof effort?.currentValue === 'string' ? effort.currentValue : undefined,
    modes: optionEntries(mode).map(entry => entry.value),
    mode: typeof mode?.currentValue === 'string' ? mode.currentValue : undefined,
  };
}

function orderedEfforts(values) {
  const list = [];
  for (const value of Array.isArray(values) ? values : []) {
    if (typeof value === 'string' && value && !list.includes(value)) list.push(value);
  }
  if (list.includes('default')) return ['default', ...list.filter(value => value !== 'default')];
  return list;
}

function sanitizeModels(raw) {
  const seen = new Set();
  const out = [];
  for (const item of Array.isArray(raw) ? raw : []) {
    const id = typeof item?.id === 'string' ? item.id.trim() : '';
    if (!id || id === DEFAULT_MODEL || seen.has(id) || !VALID_ID.test(id)) continue;
    seen.add(id);
    const efforts = orderedEfforts(item.efforts);
    out.push({
      id,
      name: typeof item.name === 'string' && item.name ? item.name : id,
      ...(efforts.length ? { efforts, defaultEffort: 'default' } : {}),
    });
  }
  return out;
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

function toResolvedModel(entry, contextWindow) {
  return {
    provider: OPENCODE,
    id: entry.id,
    name: entry.name,
    inputModalities: ['text', 'image'],
    ...(contextWindow > 0 ? { context: { contextWindow } } : {}),
    ...(entry.efforts?.length ? {
      reasoning: {
        efforts: entry.efforts.map(value => ({ id: value, name: EFFORT_LABELS[value] || value })),
        ...(entry.defaultEffort ? { defaultEffort: entry.defaultEffort } : {}),
      },
    } : {}),
  };
}

export function createOpenCode({
  directory,
  resolveCommand = () => findExecutable(undefined, ['opencode']),
  onCatalogChange,
  makeClient = options => new AcpClient(options),
  idleMs = IDLE_MS,
}) {
  let bin = resolveCommand();
  const lifetime = new AbortController();
  const live = new Map();
  const busy = new Set();
  const fileOf = id => path.join(directory, createHash('sha256').update(id).digest('hex') + '.json');
  const catalogFile = path.join(directory, 'catalog.json');
  const missingMsg = `未找到 ${NAME} 可执行文件（opencode）。请安装 OpenCode，或在 ORAC 中设置 opencodeCommand。`;

  const discovery = { models: [], defaultModel: null, contextWindow: 0 };
  let freshUntil = 0;
  let discovering;
  let lastSavedCatalog = '';
  let catalogSaving = Promise.resolve();

  function defaultEntry() {
    const efforts = orderedEfforts(discovery.defaultModel?.efforts);
    return {
      id: DEFAULT_MODEL,
      name: NAME + ' 默认模型',
      provider: OPENCODE,
      inputModalities: ['text', 'image'],
      ...(efforts.length ? { efforts, defaultEffort: 'default' } : {}),
    };
  }

  function catalog() {
    return [defaultEntry(), ...discovery.models];
  }

  const catalogSnapshot = () => JSON.stringify({
    models: discovery.models,
    defaultModel: discovery.defaultModel,
    contextWindow: discovery.contextWindow,
  });

  try {
    const saved = JSON.parse(readFileSync(catalogFile, 'utf8'));
    const models = sanitizeModels(saved?.models);
    if (models.length) {
      discovery.models = models;
      if (saved?.defaultModel && typeof saved.defaultModel.id === 'string' && VALID_ID.test(saved.defaultModel.id)) {
        const efforts = orderedEfforts(saved.defaultModel.efforts);
        discovery.defaultModel = {
          id: saved.defaultModel.id,
          name: typeof saved.defaultModel.name === 'string' && saved.defaultModel.name ? saved.defaultModel.name : saved.defaultModel.id,
          ...(efforts.length ? { efforts } : {}),
        };
      }
      if (Number.isFinite(saved?.contextWindow) && saved.contextWindow > 0) {
        discovery.contextWindow = Math.round(saved.contextWindow);
      }
      if (typeof saved?.fetchedAt === 'number' && Date.now() - saved.fetchedAt < CACHE_MS) {
        freshUntil = saved.fetchedAt + CACHE_MS;
      }
      lastSavedCatalog = catalogSnapshot();
    }
  } catch {
    // Fresh catalog; probe on first use.
  }

  function persistCatalog() {
    if (lifetime.signal.aborted || !discovery.models.length) return;
    const fingerprint = catalogSnapshot();
    if (fingerprint === lastSavedCatalog) return;
    lastSavedCatalog = fingerprint;
    const payload = {
      models: discovery.models,
      defaultModel: discovery.defaultModel,
      fetchedAt: Date.now(),
      ...(discovery.contextWindow > 0 ? { contextWindow: discovery.contextWindow } : {}),
    };
    catalogSaving = catalogSaving.then(() => saveJsonAtomic(catalogFile, payload)).catch(() => {});
  }

  function remember(models, defaultModel) {
    const clean = sanitizeModels(models);
    if (!clean.length) {
      freshUntil = Date.now() + CACHE_MS;
      return;
    }
    const prev = catalogSnapshot();
    discovery.models = clean;
    const efforts = orderedEfforts(defaultModel?.efforts);
    discovery.defaultModel = defaultModel && typeof defaultModel.id === 'string' && VALID_ID.test(defaultModel.id)
      ? {
        id: defaultModel.id,
        name: typeof defaultModel.name === 'string' && defaultModel.name ? defaultModel.name : defaultModel.id,
        ...(efforts.length ? { efforts } : {}),
      }
      : null;
    freshUntil = Date.now() + CACHE_MS;
    persistCatalog();
    if (catalogSnapshot() !== prev) {
      try { onCatalogChange?.(); } catch { /* ignore */ }
    }
  }

  function ensureBin(reprobe = false) {
    if (!bin && reprobe) bin = resolveCommand();
    return bin;
  }

  function failure(error) {
    const text = [error?.message, error?.stderr].filter(Boolean).join('\n');
    if (error?.code === -32000 || /authentication required|not logged in|please sign in|unauthorized/i.test(text)) {
      return new Error(`${NAME} 需要登录认证，请先在终端完成 opencode auth 登录后重试。`);
    }
    if (error?.code === -32002) return new Error(`${NAME} 无法恢复原会话，请从 ORAC 新建会话。`);
    if (error?.code === 'ENOENT') return new Error(missingMsg);
    return error instanceof Error ? error : new Error(String(error));
  }

  function applyConfig(entry, options) {
    const parsed = parseConfigOptions(options);
    if (parsed.models.length) entry.available = parsed.models;
    if (parsed.model) entry.model = parsed.model;
    if (parsed.efforts.length || parsed.effort !== undefined) {
      entry.efforts = parsed.efforts;
      entry.effort = parsed.effort;
    } else if (parsed.model) {
      entry.efforts = [];
      entry.effort = undefined;
    }
    if (parsed.modes.length) entry.availableModes = parsed.modes;
    entry.serverMode = parsed.mode;
    return parsed;
  }

  async function probeCatalog(force = false) {
    const executable = ensureBin(force);
    if (!executable) throw new Error(missingMsg);
    if (!force && Date.now() < freshUntil) return;
    if (force) freshUntil = 0;
    discovering ??= (async () => {
      const client = makeClient({
        name: 'opencode', command: executable, arguments: ['acp'], cwd: os.homedir(),
      });
      try {
        await client.initialize();
        const created = await client.newSession({ cwd: os.homedir() });
        const base = parseConfigOptions(created?.configOptions);
        const results = [];
        // `session/new` reports the effort variants of the current model only,
        // so walk the model option and read the effort option each switch returns.
        for (const item of base.models) {
          let efforts = base.efforts;
          if (item.id !== base.model) {
            try {
              const switched = await client.setConfigOption(created.sessionId, 'model', item.id);
              efforts = parseConfigOptions(switched?.configOptions).efforts;
            } catch {
              efforts = [];
            }
          }
          results.push({ id: item.id, name: item.name, ...(efforts.length ? { efforts } : {}) });
        }
        const defaultRaw = base.model
          ? { id: base.model, name: base.models.find(item => item.id === base.model)?.name || base.model, efforts: base.efforts }
          : null;
        remember(results, defaultRaw);
        if (typeof created?.sessionId === 'string') {
          // Probing leaves no stray conversations behind in OpenCode's store.
          const deleted = await client.request('session/delete', { sessionId: created.sessionId }).then(() => true).catch(() => false);
          if (!deleted) await client.closeSession(created.sessionId).catch(() => {});
        }
      } finally {
        client.stop();
      }
    })().finally(() => { discovering = undefined; });
    await discovering;
  }

  function findModel(id) {
    return catalog().find(item => item.id === id);
  }

  async function permission(entry, method, params) {
    const turn = entry.turn;
    if (method === 'elicitation/create') return { action: 'decline' };
    if (method !== 'session/request_permission') throw new Error('Unsupported ACP method: ' + method);
    if (!turn || turn.signal.aborted || params?.sessionId !== entry.id) return cancelled();
    const options = Array.isArray(params.options) ? params.options : [];
    const once = kind => options.find(item => item?.kind === kind && typeof item.optionId === 'string');
    const allow = once('allow_once');
    const deny = once('reject_once');
    const call = params.toolCall ?? {};
    const diff = Array.isArray(call.content) ? call.content.find(item => item?.type === 'diff') : undefined;
    const rawCommand = call.rawInput?.command ?? call.rawInput?.CommandLine ?? call.rawInput?.commandLine;
    const targetPath = diff?.path ?? call.locations?.[0]?.path ?? call.rawInput?.path ?? call.rawInput?.file_path;
    let approved = false;
    if (allow && call.toolCallId && call.title) {
      try {
        approved = await turn.approve({
          id: call.toolCallId,
          name: call.title || call.name,
          command: typeof rawCommand === 'string' && rawCommand !== call.title ? rawCommand : undefined,
          path: typeof targetPath === 'string' ? targetPath : undefined,
          change: diff ? { before: diff.oldText, after: diff.newText } : undefined,
        }, turn.signal);
      } catch { /* deny on error */ }
    }
    if (entry.turn !== turn || turn.signal.aborted) return cancelled();
    const choice = approved === true ? allow : deny;
    return choice ? { outcome: { outcome: 'selected', optionId: choice.optionId } } : cancelled();
  }

  function updates(emit) {
    const tools = new Map();
    const states = { pending: 'queued', in_progress: 'running', completed: 'completed', failed: 'failed' };
    return update => {
      if (!update || typeof update !== 'object') return;
      if (update.sessionUpdate === 'agent_message_chunk' && typeof update.content?.text === 'string') {
        if (update.content.text) emit({ type: 'text', id: update.messageId ?? 'answer', text: update.content.text });
      } else if (update.sessionUpdate === 'agent_thought_chunk' && typeof update.content?.text === 'string') {
        if (update.content.text) emit({ type: 'reasoning', text: update.content.text });
      } else if (update.sessionUpdate === 'usage_update' && typeof update.size === 'number' && update.size > 0) {
        if (Math.round(update.size) !== discovery.contextWindow) {
          discovery.contextWindow = Math.round(update.size);
          persistCatalog();
        }
      } else if (update.sessionUpdate === 'session_info_update' && typeof update.title === 'string' && update.title.trim()) {
        emit({ type: 'title', title: update.title.trim() });
      } else if (update.sessionUpdate === 'tool_call' || update.sessionUpdate === 'tool_call_update') {
        const id = update.toolCallId;
        if (typeof id !== 'string' || !id) return;
        const previous = tools.get(id);
        const name = (typeof update.name === 'string' && update.name) || previous?.name
          || (typeof update.title === 'string' && update.title) || update.kind || NAME;
        const status = states[update.status] ?? previous?.status ?? 'running';
        const rawCmd = update.rawInput?.command ?? update.rawInput?.CommandLine ?? update.rawInput?.commandLine;
        const command = typeof rawCmd === 'string' ? rawCmd : previous?.command;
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

  function release(sessionId, entry, { graceful = false } = {}) {
    if (!entry) return;
    if (live.get(sessionId) === entry) live.delete(sessionId);
    clearTimeout(entry.timer);
    if (graceful && entry.id && entry.client.running && typeof entry.client.closeSession === 'function') {
      void Promise.race([
        entry.client.closeSession(entry.id),
        new Promise(resolve => { const timer = setTimeout(resolve, 1500); timer.unref?.(); }),
      ]).catch(() => {}).finally(() => { entry.client.stop(); });
      return;
    }
    entry.client.stop();
  }

  async function bind({ sessionId, workspace, mode }) {
    const executable = ensureBin(true);
    if (!executable) throw new Error(missingMsg);
    const cwd = await realpath(workspace);
    await mkdir(directory, { recursive: true, mode: 0o700 });
    await writeFile(fileOf(sessionId), JSON.stringify({ cwd, id: null, ...(mode ? { mode } : {}) }), { flag: 'wx', mode: 0o600 });
  }

  async function open(sessionId, cwd, signal) {
    const executable = ensureBin(false);
    if (!executable) throw new Error(missingMsg);
    const file = fileOf(sessionId);
    let record;
    try {
      record = JSON.parse(await readFile(file, 'utf8'));
    } catch {
      throw new Error(`缺少 ${NAME} 会话绑定，请从 ORAC 的新建会话入口创建。`);
    }
    if (record.cwd !== cwd || (record.id !== null && !VALID_ID.test(record.id))) {
      throw new Error(`${NAME} 会话与当前工作区不匹配，请新建会话。`);
    }
    signal.throwIfAborted();
    const entry = {
      cwd,
      id: record.id ?? null,
      mode: typeof record.mode === 'string' ? record.mode : undefined,
      availableModes: [],
      model: undefined,
      available: [],
      efforts: [],
      effort: undefined,
      serverMode: undefined,
      images: false,
      timer: null,
      turn: null,
    };
    const client = makeClient({
      name: 'opencode', command: executable, arguments: ['acp'], cwd,
      onRequest: (method, params) => permission(entry, method, params),
    });
    entry.client = client;
    live.set(sessionId, entry);
    const cancel = () => client.stop();
    signal.addEventListener('abort', cancel, { once: true });
    try {
      const info = await client.initialize();
      signal.throwIfAborted();
      let response;
      if (entry.id === null) {
        response = await client.newSession({ cwd });
      } else {
        const caps = info?.agentCapabilities;
        if (caps?.sessionCapabilities?.resume) {
          try {
            response = await client.resumeSession({ sessionId: entry.id, cwd });
          } catch (error) {
            if (!caps.loadSession || (error.code !== -32601 && !/session\/(load|resume)/i.test(error.message))) throw error;
          }
        }
        if (!response) response = await client.loadSession({ sessionId: entry.id, cwd }, () => {});
      }
      if (entry.id === null) {
        if (!VALID_ID.test(response?.sessionId ?? '')) throw new Error(`${NAME} 未返回有效的会话 ID。`);
        entry.id = response.sessionId;
        await saveJsonAtomic(file, { id: entry.id, cwd, ...(entry.mode ? { mode: entry.mode } : {}) });
      } else if (response?.sessionId && response.sessionId !== entry.id) {
        throw new Error(`${NAME} 返回了不同的会话，已停止发送。`);
      }
      const parsed = applyConfig(entry, response?.configOptions);
      entry.images = info?.agentCapabilities?.promptCapabilities?.image === true;
      if (!entry.mode && parsed.mode) entry.mode = parsed.mode;
      if (entry.mode && parsed.mode && parsed.mode !== entry.mode && entry.availableModes.includes(entry.mode)) {
        const changed = await client.setConfigOption(entry.id, 'mode', entry.mode).catch(() => null);
        if (changed?.configOptions) applyConfig(entry, changed.configOptions);
      }
      return entry;
    } catch (error) {
      release(sessionId, entry);
      throw error;
    } finally {
      signal.removeEventListener('abort', cancel);
    }
  }

  async function selectModel(entry, model, reasoningEffort) {
    if (typeof model === 'string' && model && model !== DEFAULT_MODEL) {
      if (!VALID_ID.test(model)) throw new Error(`无效的 ${NAME} 模型。`);
      if (model !== entry.model) {
        let changed;
        try {
          changed = await entry.client.setConfigOption(entry.id, 'model', model);
        } catch (error) {
          if (error?.code === -32602 || /invalid|unknown model/i.test(error?.message ?? '')) {
            throw new Error(`${NAME} 不支持该模型：${model}`);
          }
          throw error;
        }
        if (changed?.configOptions) applyConfig(entry, changed.configOptions);
        if (entry.model !== model) throw new Error(`${NAME} 没有切换到所选模型：${model}`);
      }
    }
    let wanted = typeof reasoningEffort === 'string' && reasoningEffort ? reasoningEffort : undefined;
    if (wanted === 'off') wanted = 'none';
    const efforts = Array.isArray(entry.efforts) ? entry.efforts : [];
    if (wanted && efforts.length) {
      const value = efforts.includes(wanted) ? wanted : (efforts.includes('default') ? 'default' : undefined);
      if (value && value !== entry.effort) {
        try {
          const changed = await entry.client.setConfigOption(entry.id, 'effort', value);
          if (changed?.configOptions) applyConfig(entry, changed.configOptions);
        } catch (error) {
          if (value !== 'default' && efforts.includes('default')) {
            const changed = await entry.client.setConfigOption(entry.id, 'effort', 'default').catch(() => null);
            if (changed?.configOptions) applyConfig(entry, changed.configOptions);
          } else {
            throw error;
          }
        }
      }
    }
    if (entry.mode && Array.isArray(entry.availableModes) && entry.availableModes.includes(entry.mode)
      && entry.mode !== entry.serverMode) {
      const changed = await entry.client.setConfigOption(entry.id, 'mode', entry.mode).catch(() => null);
      if (changed?.configOptions) applyConfig(entry, changed.configOptions);
    }
  }

  async function run(input, { emit, approve }) {
    const { sessionId, workspace, model, reasoningEffort, text, images } = input;
    if (!ensureBin(false)) throw new Error(missingMsg);
    if (busy.has(sessionId)) throw new Error(`此 ${NAME} 会话正在运行，请稍后重试。`);
    const signal = AbortSignal.any([input.signal, lifetime.signal]);
    signal.throwIfAborted();
    busy.add(sessionId);
    let entry = live.get(sessionId);
    if (entry) clearTimeout(entry.timer);
    let deadline;
    const abort = () => {
      deadline = setTimeout(() => entry.client.stop(), 1800);
      deadline.unref?.();
    };
    let keep = false;
    try {
      const cwd = await realpath(workspace);
      if (entry && entry.cwd !== cwd) throw new Error(`${NAME} 工作区路径已变化，请新建会话。`);
      if (!entry?.client.running) entry = await open(sessionId, cwd, signal);
      signal.throwIfAborted();
      signal.addEventListener('abort', abort, { once: true });
      if (images.length && !entry.images) throw new Error(`当前 ${NAME} 不支持图片。`);
      await selectModel(entry, model, reasoningEffort);
      signal.throwIfAborted();
      entry.turn = { approve, signal };
      const result = await entry.client.prompt({
        sessionId: entry.id,
        signal,
        onUpdate: updates(emit),
        blocks: [...(text ? [{ type: 'text', text }] : []), ...images],
      });
      signal.throwIfAborted();
      if (result?.stopReason && result.stopReason !== 'end_turn') {
        throw new Error(`${NAME} 已停止回复（${result.stopReason}）。`);
      }
      if (result?.usage) emit({ type: 'usage', usage: usageOf(result.usage) });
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
          entry.timer = setTimeout(() => release(sessionId, entry, { graceful: true }), idleMs);
          entry.timer.unref?.();
        }
      }
    }
  }

  async function setMode(sessionId, mode) {
    if (typeof mode !== 'string' || !mode.trim()) throw new Error('无效的模式。');
    const file = fileOf(sessionId);
    const record = JSON.parse(await readFile(file, 'utf8'));
    record.mode = mode;
    await saveJsonAtomic(file, record);
    const entry = live.get(sessionId);
    if (entry) {
      entry.mode = mode;
      if (entry.id && entry.client.running && !busy.has(sessionId)) {
        try {
          await entry.client.setMode(entry.id, mode);
          entry.serverMode = mode;
        } catch (error) {
          const changed = await entry.client.setConfigOption(entry.id, 'mode', mode).catch(() => null);
          if (!changed) throw error;
          if (changed.configOptions) applyConfig(entry, changed.configOptions);
        }
      }
    }
    return { mode };
  }

  async function sessionInfo(sessionId) {
    const entry = live.get(sessionId);
    if (entry) {
      return {
        id: 'opencode',
        provider: OPENCODE,
        name: NAME,
        mode: entry.mode || entry.serverMode || 'build',
        modes: entry.availableModes || [],
        busy: busy.has(sessionId),
      };
    }
    try {
      const record = JSON.parse(await readFile(fileOf(sessionId), 'utf8'));
      return {
        id: 'opencode',
        provider: OPENCODE,
        name: NAME,
        mode: record.mode || 'build',
        modes: [],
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
    id: 'opencode',
    provider: OPENCODE,
    name: NAME,
    description: DESCRIPTION,
    errorCode: 'OPENCODE_ERROR',
    bind,
    run,
    setMode,
    sessionInfo,
    pruneBindings,
    async describe(params) {
      let error;
      const force = params.get('refresh') === '1';
      const executable = ensureBin(force);
      if (executable && (params.get('models') === '1' || force)) {
        try {
          await probeCatalog(force);
          await catalogSaving;
        } catch (cause) {
          error = failure(cause).message.includes('登录') ? 'login' : 'models';
        }
      }
      return {
        id: 'opencode',
        provider: OPENCODE,
        name: NAME,
        description: DESCRIPTION,
        available: !!executable,
        models: executable ? catalog().map(entry => ({
          id: entry.id,
          name: entry.name,
          ...(entry.efforts?.length ? { efforts: entry.efforts, defaultEffort: entry.defaultEffort } : {}),
        })) : [],
        error,
        cached: Date.now() < freshUntil,
      };
    },
    status() {
      return { id: 'opencode', provider: OPENCODE, name: NAME, available: !!bin, models: discovery.models.length };
    },
    async model({ model = DEFAULT_MODEL, effort } = {}) {
      if (!ensureBin(true)) throw new Error(missingMsg);
      const wantedModel = typeof model === 'string' && model ? model : DEFAULT_MODEL;
      if (!VALID_ID.test(wantedModel)) throw new Error(`请选择可用的 ${NAME} 模型。`);
      if (wantedModel !== DEFAULT_MODEL) {
        if (!discovery.models.some(entry => entry.id === wantedModel)) {
          await probeCatalog(false).catch(() => {});
        }
        if (discovery.models.length > 0 && !discovery.models.some(entry => entry.id === wantedModel)) {
          throw new Error(`请选择可用的 ${NAME} 模型。`);
        }
      }
      const entry = findModel(wantedModel);
      const efforts = entry?.efforts ?? [];
      let chosenEffort;
      if (typeof effort === 'string' && effort) {
        if (efforts.includes(effort)) chosenEffort = effort;
        else if (efforts.length) throw new Error(`模型 ${wantedModel} 不支持推理档位：${effort}`);
      } else if (efforts.includes('default')) {
        chosenEffort = 'default';
      }
      return {
        model: wantedModel,
        ...(chosenEffort && chosenEffort !== 'default' ? { reasoningEffort: chosenEffort } : {}),
      };
    },
    async listModels() {
      if (!ensureBin(false)) return [];
      return catalog().map(entry => toResolvedModel(entry, discovery.contextWindow));
    },
    async resolveModel(_provider, id) {
      if (typeof id !== 'string' || !id || !VALID_ID.test(id)) throw new Error(`无效的 ${NAME} 模型。`);
      const found = findModel(id);
      if (found) return toResolvedModel(found, discovery.contextWindow);
      return toResolvedModel({ id, name: id }, discovery.contextWindow);
    },
    signal: lifetime.signal,
    dispose() {
      lifetime.abort();
      for (const [id, entry] of live) release(id, entry);
    },
  };
}

export function registerOpenCode(ctx, config = {}, extra = {}) {
  const resolveCommand = () => findExecutable(config.opencodeCommand, ['opencode']);
  const route = createOpenCode({
    directory: path.join(ctx.profileContext.dir, 'dsh-orac', 'opencode'),
    resolveCommand,
    onCatalogChange: () => { try { ctx.emit?.('llm/adapters-updated'); } catch { /* ignore */ } },
  });
  ctx.effect(() => () => route.dispose());
  ctx.llm.registerAdapter([OPENCODE], createAgentAdapter(ctx, route.signal, route, extra));
  registerPicker(ctx, {
    path: 'opencode',
    provider: OPENCODE,
    name: NAME,
    describe: route.describe,
    model: route.model,
    prepare: route.bind,
  });
  return route;
}

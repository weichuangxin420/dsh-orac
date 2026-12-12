/**
 * Generic Custom ACP v1 Agent Hub for ORAC.
 *
 * Lets operators declare any ACP-compatible CLI in `cordis.patch.yml` under
 * `config.acpAgents` and get full native DSH integration: picker card,
 * per-session workspace binding, cross-process resume, DSH single-shot diff
 * approval, tool cards, mode switching, and disk-cached model catalog.
 */

import { createHash, randomUUID } from 'node:crypto';
import { accessSync, constants, readFileSync, statSync } from 'node:fs';
import { mkdir, readdir, readFile, realpath, rename, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

import { AcpClient } from './acp.js';
import { clampEffort, groupModels, normalizeEffort } from './antigravity.js';
import { createAgentAdapter, registerPicker } from './route.js';
import { usageOf } from './turns.js';

const DEFAULT_MODEL = 'acp-default';
const IDLE_MS = 5 * 60_000;
const CACHE_MS = 15 * 60_000;
const VALID_SLUG = /^[a-z0-9][a-z0-9-]{0,31}$/u;
const VALID_ID = id => typeof id === 'string' && /^[a-zA-Z0-9][a-zA-Z0-9._:/-]{0,199}$/u.test(id);
const RESERVED_IDS = new Set(['minimax', 'minimax-code', 'codex', 'codex-bridge', 'antigravity', 'antigravity-cli', 'native', 'dsh']);
const EFFORT_LABELS = { low: 'Low', medium: 'Medium', high: 'High', xhigh: 'XHigh', max: 'Max' };

export function resolveExecutable(configured) {
  if (typeof configured !== 'string' || !configured.trim()) return undefined;
  const name = configured.trim();
  const folders = [
    ...String(process.env.PATH ?? '').split(path.delimiter),
    path.join(os.homedir(), '.local', 'bin'),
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
    } catch {
      return false;
    }
  });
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

function normalizeSpec(raw) {
  if (!raw || typeof raw !== 'object') return null;
  const id = typeof raw.id === 'string' ? raw.id.trim().toLowerCase() : '';
  if (!VALID_SLUG.test(id) || RESERVED_IDS.has(id)) return null;
  const name = typeof raw.name === 'string' && raw.name.trim() ? raw.name.trim().slice(0, 48) : id;
  const command = typeof raw.command === 'string' && raw.command.trim() ? raw.command.trim() : '';
  if (!command) return null;
  const args = Array.isArray(raw.args) ? raw.args.map(String) : ['acp'];
  const description = typeof raw.description === 'string' && raw.description.trim()
    ? raw.description.trim().slice(0, 160)
    : `使用本机 ${name}（ACP），在当前工作区调用工具。`;
  const env = raw.env && typeof raw.env === 'object'
    ? Object.fromEntries(Object.entries(raw.env).filter(([, v]) => typeof v === 'string'))
    : undefined;
  return { id, provider: 'acp:' + id, name, command, args, description, env };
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

const cancelled = () => ({ outcome: { outcome: 'cancelled' } });

export function createCustomAcpAgent({
  spec,
  directory,
  onCatalogChange,
  makeClient = options => new AcpClient(options),
  resolveCommand = () => resolveExecutable(spec.command),
  idleMs = IDLE_MS,
}) {
  let bin = resolveCommand();
  const lifetime = new AbortController();
  const live = new Map();
  const busy = new Set();
  const fileOf = id => path.join(directory, createHash('sha256').update(id).digest('hex') + '.json');
  const catalogFile = path.join(directory, 'catalog.json');
  const missingMsg = `未找到 ${spec.name} 可执行文件（${spec.command}）。`;
  const defaultEntry = { id: DEFAULT_MODEL, name: `${spec.name} 默认模型`, provider: spec.provider, inputModalities: ['text', 'image'] };

  let models = [defaultEntry];
  let freshUntil = 0;
  let contextWindow = 0;
  let lastSavedCatalog = '';
  let discovering;

  try {
    const saved = JSON.parse(readFileSync(catalogFile, 'utf8'));
    if (Array.isArray(saved?.models) && saved.models.length > 0) {
      models = [defaultEntry, ...saved.models];
      if (typeof saved.fetchedAt === 'number' && Date.now() - saved.fetchedAt < CACHE_MS) {
        freshUntil = saved.fetchedAt + CACHE_MS;
      }
      if (typeof saved.contextWindow === 'number' && saved.contextWindow > 0) contextWindow = saved.contextWindow;
      lastSavedCatalog = JSON.stringify({ models: saved.models, contextWindow });
    }
  } catch {
    // Fresh custom agent directory.
  }

  let catalogSaving = Promise.resolve();
  function persistCatalog() {
    if (lifetime.signal.aborted) return;
    const discovered = models.filter(m => m.id !== DEFAULT_MODEL);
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

  function remember(rawModels) {
    const grouped = groupModels(rawModels).map(m => ({ ...m, provider: spec.provider }));
    if (!grouped.length) return;
    const prevKey = JSON.stringify(models.slice(1));
    models = [defaultEntry, ...grouped];
    freshUntil = Date.now() + CACHE_MS;
    persistCatalog();
    if (JSON.stringify(grouped) !== prevKey) {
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
      return new Error(`${spec.name} 需要登录认证，请先在终端完成登录后重试。`);
    }
    if (error?.code === -32002) return new Error(`${spec.name} 无法恢复原会话，请从 ORAC 新建会话。`);
    if (error?.code === 'ENOENT') return new Error(missingMsg);
    return error instanceof Error ? error : new Error(String(error));
  }

  async function probeCatalog(force = false) {
    const executable = ensureBin(force);
    if (!executable) throw new Error(missingMsg);
    if (!force && Date.now() < freshUntil) return;
    if (force) freshUntil = 0;
    discovering ??= (async () => {
      const client = makeClient({
        name: spec.id, command: executable, arguments: spec.args, cwd: os.homedir(), env: spec.env,
      });
      try {
        await client.initialize();
        const created = await client.newSession({ cwd: os.homedir() });
        const raw = Array.isArray(created?.models?.availableModels)
          ? created.models.availableModels.filter(m => VALID_ID(m?.modelId)).map(m => ({ id: m.modelId, name: m.name || m.modelId }))
          : [];
        if (raw.length) remember(raw);
        else freshUntil = Date.now() + CACHE_MS;
        if (typeof created?.sessionId === 'string') {
          await client.closeSession(created.sessionId).catch(() => {});
        }
      } finally {
        client.stop();
      }
    })().finally(() => { discovering = undefined; });
    await discovering;
  }

  function findModel(id) {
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

  function toResolvedModel(entry, idOverride) {
    return {
      provider: spec.provider,
      id: idOverride ?? entry.id,
      name: entry.name,
      inputModalities: ['text', 'image'],
      ...(contextWindow > 0 ? { context: { contextWindow } } : {}),
      ...(entry.efforts?.length ? {
        reasoning: {
          efforts: entry.efforts.map(v => ({ id: v, name: EFFORT_LABELS[v] || v })),
          ...(entry.defaultEffort ? { defaultEffort: entry.defaultEffort } : {}),
        },
      } : {}),
    };
  }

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
      } catch { /* Deny on error */ }
    }
    if (entry.turn !== turn || turn.signal.aborted) return cancelled();
    const choice = approved === true ? allow : deny;
    return choice ? { outcome: { outcome: 'selected', optionId: choice.optionId } } : cancelled();
  }

  function updates(emit) {
    const tools = new Map();
    const states = { pending: 'queued', in_progress: 'running', completed: 'completed', failed: 'failed' };
    return update => {
      if (update.sessionUpdate === 'agent_message_chunk' && typeof update.content?.text === 'string') {
        emit({ type: 'text', id: update.messageId ?? 'answer', text: update.content.text });
      } else if (update.sessionUpdate === 'agent_thought_chunk' && typeof update.content?.text === 'string' && update.content.text) {
        emit({ type: 'reasoning', text: update.content.text });
      } else if (update.sessionUpdate === 'usage_update' && typeof update.size === 'number' && update.size > 0) {
        if (Math.round(update.size) !== contextWindow) {
          contextWindow = Math.round(update.size);
          persistCatalog();
        }
      } else if (update.sessionUpdate === 'session_info_update' && typeof update.title === 'string' && update.title.trim()) {
        emit({ type: 'title', title: update.title.trim() });
      } else if (['tool_call', 'tool_call_update'].includes(update.sessionUpdate)) {
        const id = update.toolCallId;
        const previous = tools.get(id);
        const name = update.title || previous?.name || update.kind || spec.name;
        const status = states[update.status] ?? previous?.status ?? 'running';
        const rawCmd = update.rawInput?.command ?? update.rawInput?.CommandLine ?? update.rawInput?.commandLine;
        const command = typeof rawCmd === 'string' ? rawCmd : previous?.command;
        const diffItem = Array.isArray(update.content) ? update.content.find(item => item?.type === 'diff') : undefined;
        const locPath = diffItem?.path ?? update.locations?.[0]?.path ?? update.rawInput?.path ?? update.rawInput?.file_path;
        const targetPath = typeof locPath === 'string' ? locPath : previous?.path;
        const output = extractOutput(update) ?? previous?.output;
        const diff = diffItem ? { path: diffItem.path || targetPath || '', before: diffItem.oldText, after: diffItem.newText } : previous?.diff;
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
        new Promise(resolve => { const t = setTimeout(resolve, 1500); t.unref?.(); }),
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
      throw new Error(`缺少 ${spec.name} 会话绑定，请从 ORAC 的新建会话入口创建。`);
    }
    if (record.cwd !== cwd || (record.id !== null && !VALID_ID(record.id))) {
      throw new Error(`${spec.name} 会话与当前工作区不匹配，请新建会话。`);
    }
    signal.throwIfAborted();
    const entry = { cwd, id: record.id, defaultModel: record.defaultModel, mode: record.mode, availableModes: [] };
    const client = makeClient({
      name: spec.id, command: executable, arguments: spec.args, cwd, env: spec.env,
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
        if (!VALID_ID(response.sessionId)) throw new Error(`${spec.name} 未返回有效的会话 ID。`);
        entry.id = response.sessionId;
        entry.defaultModel = response.models?.currentModelId;
        await saveJsonAtomic(file, { id: entry.id, cwd, defaultModel: entry.defaultModel, ...(entry.mode ? { mode: entry.mode } : {}) });
      } else if (response.sessionId && response.sessionId !== entry.id) {
        throw new Error(`${spec.name} 返回了不同的会话，已停止发送。`);
      }
      entry.images = info?.agentCapabilities?.promptCapabilities?.image === true;
      entry.current = response.models?.currentModelId;
      entry.available = response.models?.availableModels?.filter(m => VALID_ID(m.modelId))
        .map(m => ({ id: m.modelId, name: m.name || m.modelId }));
      if (entry.available?.length) remember(entry.available);
      const modeOption = response.configOptions?.find(opt => opt.id === 'mode');
      if (Array.isArray(modeOption?.options) && modeOption.options.length > 0) {
        entry.availableModes = modeOption.options.map(o => o.value).filter(v => typeof v === 'string');
      } else if (Array.isArray(response.modes?.availableModes)) {
        entry.availableModes = response.modes.availableModes.map(m => m.id).filter(v => typeof v === 'string');
      }
      if (entry.mode && response.modes?.currentModeId && response.modes.currentModeId !== entry.mode) {
        await client.setMode(entry.id, entry.mode);
      } else if (!entry.mode && response.modes?.currentModeId) {
        entry.mode = response.modes.currentModeId;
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
    if (!ensureBin(false)) throw new Error(missingMsg);
    if (busy.has(sessionId)) throw new Error(`此 ${spec.name} 会话正在运行，请稍后重试。`);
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
      if (entry && entry.cwd !== cwd) throw new Error(`${spec.name} 工作区路径已变化，请新建会话。`);
      if (!entry?.client.running) entry = await open(sessionId, cwd, signal);
      signal.throwIfAborted();
      signal.addEventListener('abort', abort, { once: true });
      if (images.length && !entry.images) throw new Error(`当前 ${spec.name} 不支持图片。`);

      const wantedEffort = normalizeEffort(reasoningEffort);
      let selected = model === DEFAULT_MODEL ? entry.defaultModel : model;
      if (model === DEFAULT_MODEL && selected && wantedEffort) {
        const { entry: defGroup } = findModel(selected);
        const clamped = clampEffort(defGroup?.efforts, wantedEffort, defGroup?.defaultEffort);
        if (clamped && defGroup?.variants?.[clamped]) selected = defGroup.variants[clamped];
      } else {
        const { entry: group, effortFromId } = findModel(model);
        if (group && group.id !== DEFAULT_MODEL) {
          if (group.efforts?.length) {
            const clamped = clampEffort(group.efforts, wantedEffort ?? effortFromId, group.defaultEffort);
            if (clamped && group.variants?.[clamped]) selected = group.variants[clamped];
          } else {
            selected = group.id;
          }
        }
      }
      if (selected && selected !== entry.current) {
        if (!entry.available?.length || entry.available.some(m => m.id === selected)) {
          await entry.client.setModel(entry.id, selected);
          entry.current = selected;
        }
      }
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
        throw new Error(`${spec.name} 已停止回复（${result.stopReason}）。`);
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
        await entry.client.setMode(entry.id, mode);
      }
    }
    return { mode };
  }

  async function sessionInfo(sessionId) {
    const entry = live.get(sessionId);
    if (entry) {
      return {
        id: spec.id,
        provider: spec.provider,
        name: spec.name,
        mode: entry.mode || 'default',
        modes: entry.availableModes || [],
        busy: busy.has(sessionId),
      };
    }
    try {
      const record = JSON.parse(await readFile(fileOf(sessionId), 'utf8'));
      return {
        id: spec.id,
        provider: spec.provider,
        name: spec.name,
        mode: record.mode || 'default',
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
    id: spec.id,
    provider: spec.provider,
    name: spec.name,
    description: spec.description,
    errorCode: 'ACP_AGENT_ERROR',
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
        } catch (cause) {
          error = failure(cause).message.includes('登录') ? 'login' : 'models';
        }
      }
      return {
        id: spec.id,
        provider: spec.provider,
        name: spec.name,
        description: spec.description,
        available: !!executable,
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
      return { id: spec.id, provider: spec.provider, name: spec.name, available: !!bin, models: Math.max(0, models.length - 1) };
    },
    async model({ model = DEFAULT_MODEL }) {
      if (!ensureBin(true)) throw new Error(missingMsg);
      if (!VALID_ID(model)) throw new Error(`请选择可用的 ${spec.name} 模型。`);
      return model;
    },
    async listModels() {
      if (!ensureBin(false)) return [];
      return models.map(m => toResolvedModel(m));
    },
    async resolveModel(_provider, id) {
      if (!VALID_ID(id)) throw new Error(`无效的 ${spec.name} 模型。`);
      const { entry } = findModel(id);
      return toResolvedModel(entry ?? { id, name: id }, id);
    },
    signal: lifetime.signal,
    dispose() {
      lifetime.abort();
      for (const [id, entry] of live) release(id, entry);
    },
  };
}

export function registerCustomAcpAgents(ctx, config = {}, extra = {}) {
  const configured = Array.isArray(config.acpAgents) ? config.acpAgents : [];
  const agents = new Map();

  for (const raw of configured) {
    const spec = normalizeSpec(raw);
    if (!spec || agents.has(spec.id)) continue;
    const route = createCustomAcpAgent({
      spec,
      directory: path.join(ctx.profileContext.dir, 'dsh-orac', 'acp', spec.id),
      onCatalogChange: () => { try { ctx.emit?.('llm/adapters-updated'); } catch { /* ignore */ } },
    });
    agents.set(spec.id, route);
    ctx.effect(() => () => route.dispose());
    ctx.llm.registerAdapter([spec.provider], createAgentAdapter(ctx, route.signal, route, extra));
    registerPicker(ctx, {
      path: 'custom/' + spec.id,
      provider: spec.provider,
      name: spec.name,
      describe: route.describe,
      model: route.model,
      prepare: route.bind,
    });
  }

  ctx.effect(() => ctx.connection.fetch.register({
    path: '/api/dsh-orac/custom',
    methods: ['GET'],
    requestBody: 'buffered',
    async fetch(request) {
      const headers = { 'Cache-Control': 'no-store' };
      const params = new URL(request.url).searchParams;
      const list = await Promise.all(Array.from(agents.values(), route => route.describe(params)));
      return Response.json({ ok: true, agents: list }, { headers });
    },
  }));

  return {
    list: () => Array.from(agents.values()),
    status: () => Array.from(agents.values(), route => route.status()),
    async sessionInfo(sessionId) {
      for (const route of agents.values()) {
        const info = await route.sessionInfo(sessionId).catch(() => null);
        if (info) return info;
      }
      return null;
    },
    async setMode(sessionId, mode) {
      for (const route of agents.values()) {
        const info = await route.sessionInfo(sessionId).catch(() => null);
        if (info) return route.setMode(sessionId, mode);
      }
      return null;
    },
    async pruneBindings(validIds) {
      let total = 0;
      for (const route of agents.values()) total += await route.pruneBindings(validIds);
      return total;
    },
  };
}

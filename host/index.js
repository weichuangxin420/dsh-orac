/**
 * dsh-orac — run MiniMax Code, VPS Codex, Antigravity CLI, Claude Code CLI,
 * Codex CLI, and custom ACP agents in native DSH sessions.
 *
 * Host half only. On load it mirrors `mcode acp` conversations into stored DSH
 * sessions (so they appear in their workspace), registers the `minimax-code`,
 * `codex-bridge`, `antigravity-cli`, `claude-code-cli`, and `codex-cli` routes,
 * and serves structured tool activity, approvals, session mode controls, and history import.
 */

import manifest from '../package.json' with { type: 'json' };
import { randomUUID } from 'node:crypto';
import { existsSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { AcpClient } from './acp.js';
import { createActivityStore } from './activity.js';
import { PROVIDER, createAdapter } from './adapter.js';
import { registerAntigravity } from './antigravity.js';
import { registerClaudeCode } from './claude-code.js';
import { isExecutableFile, nvmBinDirs } from './cli-utils.js';
import { registerCodexCli } from './codex-cli.js';
import { registerOpenCode } from './opencode.js';
import { registerCodex } from './codex.js';
import { registerCustomAcpAgents } from './custom-acp.js';
import { diagnostics } from './diagnostics.js';
import { unifiedDiff } from './diff.js';
import { existingImports } from './history.js';
import { mirrorSessions } from './importer.js';
import { ANTIGRAVITY, CLAUDE_CODE, CODEX, CODEX_CLI, OPENCODE, isFullAccessPreset, registerPicker } from './route.js';
import { defaultSessionRoot } from './session-store.js';
import { PluginStore } from './store.js';
import { modelSelectionEvent, renderTurns, titleEvent, titleFor } from './turns.js';
import { watchSessionStore } from './watch.js';

export const name = 'dsh-orac';

export const inject = ['llm', 'sessionPersistence', 'profileContext', 'tools', 'agentDefaultModel', 'connection'];

const BASE = '/api/dsh-orac';
const DEFAULT_MODEL = 'minimax/MiniMax-M4';
const DEFAULT_SYNC_MINUTES = 10;

/** Pick the `mcode` executable: configured, then nvm (semver desc), then PATH. */
function resolveCommand(config) {
  if (typeof config.command === 'string' && config.command.length > 0) return config.command;
  const candidates = [
    ...nvmBinDirs().map(dir => path.join(dir, 'mcode')),
    path.join(os.homedir(), '.local', 'bin', 'mcode'),
    '/opt/homebrew/bin/mcode',
    '/usr/local/bin/mcode',
    '/usr/bin/mcode',
  ];
  for (const candidate of candidates) {
    if (existsSync(candidate)) return candidate;
  }
  return 'mcode';
}

const EXECUTABLE_CACHE_MS = 5_000;

function checkExecutableOnPath(command) {
  if (typeof command !== 'string' || command.length === 0) return false;
  const files = path.isAbsolute(command)
    ? [command]
    : String(process.env.PATH ?? '').split(path.delimiter)
      .filter((folder) => path.isAbsolute(folder))
      .map((folder) => path.join(folder, command));
  return files.some(isExecutableFile);
}

async function sessionFormatVersion(persistence) {
  try {
    const all = await persistence.list();
    const version = all?.[0]?.header?.version;
    if (typeof version === 'number') return version;
  } catch {
    // fall through to current released version
  }
  return 4;
}

/**
 * Register the plugin.
 * @param {any} ctx Cordis context
 * @param {any} [config] plugin configuration from the profile patch
 */
export function apply(ctx, config = {}) {
  const log = (message) => {
    try {
      (ctx.logger?.warn ?? ctx.logger?.info)?.call(ctx.logger, message);
    } catch {
      // logging must never break the plugin
    }
  };
  const executableCache = new Map();
  function hasExecutable(target, { fresh = false } = {}) {
    if (typeof target !== 'string' || target.length === 0) return false;
    const now = Date.now();
    const cached = executableCache.get(target);
    if (!fresh && cached && now - cached.at < EXECUTABLE_CACHE_MS) return cached.ok;
    const ok = checkExecutableOnPath(target);
    executableCache.set(target, { ok, at: now });
    if (executableCache.size > 32) executableCache.delete(executableCache.keys().next().value);
    return ok;
  }
  const command = resolveCommand(config);
  const permissionMode = typeof config.permissionMode === 'string' ? config.permissionMode : 'auto';
  const activity = createActivityStore({
    directory: path.join(ctx.profileContext.dir, 'dsh-orac', 'activity'),
  });

  /** mcode session id -> { dshSessionId, signal } for live turns */
  const liveMiniMax = new Map();
  let agentsService = null;

  async function requestMiniMaxPermission(params) {
    const options = Array.isArray(params?.options) ? params.options : [];
    const once = (kind) => options.find((option) => option?.kind === kind && typeof option?.optionId === 'string');
    if (permissionMode === 'default') {
      const active = typeof params?.sessionId === 'string' ? liveMiniMax.get(params.sessionId) : undefined;
      const agent = active ? agentsService?.get?.(active.dshSessionId) : undefined;
      const approval = ctx.get?.('approval');
      const allow = once('allow_once');
      const deny = once('reject_once');
      const call = params?.toolCall ?? {};
      const diffItem = Array.isArray(call.content) ? call.content.find(item => item?.type === 'diff') : undefined;
      const rawCmd = call.rawInput?.command ?? call.rawInput?.CommandLine ?? call.input?.command;
      const targetPath = diffItem?.path ?? call.locations?.[0]?.path ?? call.rawInput?.path ?? call.rawInput?.file_path;
      const diff = diffItem ? unifiedDiff(diffItem.oldText, diffItem.newText, { path: targetPath }) : null;
      let approved = false;
      if (agent && allow && !active?.signal?.aborted && isFullAccessPreset(ctx, agent)) {
        approved = true;
      } else if (agent && approval && allow && !active?.signal?.aborted) {
        const workdir = agent.session.header.cwd;
        const callId = call.toolCallId || ('mcode-' + randomUUID().slice(0, 8));
        const toolName = call.title || call.name || 'MiniMax Code';
        const reason = [
          'MiniMax Code · ' + toolName,
          workdir,
          typeof rawCmd === 'string' ? rawCmd : undefined,
          typeof targetPath === 'string' ? targetPath : undefined,
          diff?.text?.length > 4000 ? diff.text.slice(0, 4000) + '\n…（仅显示前 4000 个字符）' : diff?.text,
        ].filter(Boolean).join('\n');
        const clear = activity.setApproval(active.dshSessionId, callId, {
          agent: 'MiniMax Code',
          name: toolName,
          workdir,
          command: typeof rawCmd === 'string' ? rawCmd : undefined,
          path: typeof targetPath === 'string' ? targetPath : undefined,
          diff: diff ? { path: diff.path, text: diff.text, added: diff.added, removed: diff.removed, truncated: Boolean(diff.truncated) } : null,
        });
        try {
          const outcome = await approval.request({
            agent, signal: active.signal, callId, toolName, reason,
          });
          approved = !active.signal?.aborted && outcome === 'allowed-once';
        } catch {
          approved = false;
        } finally {
          clear();
        }
      }
      if (active?.signal?.aborted) return { outcome: { outcome: 'cancelled' } };
      const choice = approved ? allow : deny;
      return choice ? { outcome: { outcome: 'selected', optionId: choice.optionId } } : { outcome: { outcome: 'cancelled' } };
    }

    const allow = once('allow_always')
      ?? once('allow_once')
      ?? options.find((option) => typeof option?.optionId === 'string');
    if (allow === undefined) return { outcome: { outcome: 'cancelled' } };
    return { outcome: { outcome: 'selected', optionId: allow.optionId } };
  }

  const acp = new AcpClient({
    command,
    arguments: ['acp'],
    cwd: os.homedir(),
    log,
    onRequest: async (method, params) => {
      if (method === 'session/request_permission') return requestMiniMaxPermission(params);
      throw new Error('unsupported client method: ' + method);
    },
    onExit: (error) => {
      if (error === null) return;
      log('[minimax-code] ACP connection lost: ' + error.message);
    },
  });

  const storePromise = (async () => {
    const directory = path.join(ctx.profileContext.dir, 'dsh-orac');
    return PluginStore.load(directory);
  })();

  let loadedStore = null;
  /** Optional: profiles without workspaces still get the model route. */
  let workspaces = null;
  let agyRoute = null;
  let claudeRoute = null;
  let codexCliRoute = null;
  let opencodeRoute = null;
  let customAcp = null;
  let codexService = null;

  const adapter = createAdapter({
    acp,
    activity,
    toolActivity: config.toolActivity,
    turnNumberOf: (dshSessionId) => {
      const agent = agentsService?.get?.(dshSessionId);
      const turns = (agent?.session?.snapshotEvents?.() ?? []).filter(e => e.type === 'turn/start').length;
      return Math.max(1, turns);
    },
    onTurnStart: (mcodeSessionId, dshSessionId, signal) => {
      busySessions.add(mcodeSessionId);
      liveMiniMax.set(mcodeSessionId, { dshSessionId, signal });
      return () => {
        busySessions.delete(mcodeSessionId);
        if (liveMiniMax.get(mcodeSessionId)?.dshSessionId === dshSessionId) liveMiniMax.delete(mcodeSessionId);
      };
    },
    store: {
      get mirrors() {
        return loadedStore?.mirrors ?? {};
      },
      mirrorOf: (id) => loadedStore?.mirrorOf(id),
      remember: (id, record) => loadedStore?.remember(id, record),
      forget: (id) => loadedStore?.forget(id),
      get catalog() {
        return loadedStore?.catalog ?? null;
      },
      set catalog(value) {
        if (loadedStore !== null) loadedStore.catalog = value;
      },
      save: () => loadedStore?.save(),
    },
    log,
    permissionMode,
    defaultSelection: async () => ctx.agentDefaultModel.currentSelection(),
    sessionCwd: async (sessionId) => {
      try {
        const snapshot = await ctx.sessionPersistence.stat(sessionId);
        return snapshot?.header?.cwd;
      } catch {
        return undefined;
      }
    },
    onCatalogChange: () => { try { ctx.emit?.('llm/adapters-updated'); } catch { /* ignore */ } },
    attachments: () => ctx.get?.('attachments'),
    delegateStream: (options) => ctx.llm.stream(options),
  });

  let disposed = false;
  let syncing = null;
  /** mcode session ids with a live prompt in flight */
  const busySessions = new Set();
  let lastSync = null;
  let lastError = null;
  let watching = false;
  const sessionRoot = typeof config.sessionStore === 'string' && config.sessionStore.length > 0
    ? config.sessionStore
    : defaultSessionRoot();

  /** Run one mirror pass, coalescing concurrent callers. */
  function sync() {
    if (syncing !== null) return syncing;
    syncing = (async () => {
      const store = await storePromise;
      if (workspaces === null) {
        return { imported: [], updated: [], skipped: 0, failed: [] };
      }
      const modelId = typeof config.model === 'string' && config.model.length > 0
        ? config.model
        : (await adapter.defaultModelId()) ?? DEFAULT_MODEL;
      const result = await mirrorSessions({
        acp,
        persistence: ctx.sessionPersistence,
        workspaces,
        store,
        log,
        provider: PROVIDER,
        modelId,
        sessionRoot,
        busy: (sessionId) => busySessions.has(sessionId),
      });
      lastSync = { at: Date.now(), ...result };
      lastError = null;
      if (result.imported.length > 0 || result.updated.length > 0) {
        log('[minimax-code] mirrored ' + String(result.imported.length) + ' new, '
          + String(result.updated.length) + ' updated conversation(s)');
      }
      if (result.failed.length > 0) {
        log('[minimax-code] ' + String(result.failed.length) + ' conversation(s) failed to mirror');
      }
      return result;
    })().finally(() => {
      syncing = null;
    });
    return syncing;
  }

  /** Run a sync pass and keep its failure visible on the status page. */
  function syncQuietly(reason) {
    if (!hasExecutable(command)) return;
    void sync().catch((error) => {
      lastError = error instanceof Error ? error.message : String(error);
      log('[dsh-orac] ' + reason + ' failed: ' + lastError);
    });
  }

  let codexStatus = () => ({ available: false, connections: 0 });
  let antigravityStatus = () => ({ available: false, models: 0 });
  let claudeStatus = () => ({ available: false, models: 0 });
  let codexCliStatus = () => ({ available: false, models: 0 });
  let opencodeStatus = () => ({ available: false, models: 0 });

  ctx.llm.registerAdapter([PROVIDER], adapter);
  ctx.inject(['agents', 'workspaceRegistry'], child => {
    agentsService = child.agents;
    agyRoute = registerAntigravity(child, config, { activity, toolActivity: config.toolActivity });
    claudeRoute = registerClaudeCode(child, config, { activity, toolActivity: config.toolActivity });
    codexCliRoute = registerCodexCli(child, config, { activity, toolActivity: config.toolActivity });
    opencodeRoute = registerOpenCode(child, config, { activity, toolActivity: config.toolActivity });
    customAcp = registerCustomAcpAgents(child, config, { activity, toolActivity: config.toolActivity });
    antigravityStatus = () => agyRoute.status();
    claudeStatus = () => claudeRoute.status();
    codexCliStatus = () => codexCliRoute.status();
    opencodeStatus = () => opencodeRoute.status();
    child.effect(() => () => {
      antigravityStatus = () => ({ available: false, models: 0 });
      claudeStatus = () => ({ available: false, models: 0 });
      codexCliStatus = () => ({ available: false, models: 0 });
      opencodeStatus = () => ({ available: false, models: 0 });
      agyRoute = null;
      claudeRoute = null;
      codexCliRoute = null;
      opencodeRoute = null;
      customAcp = null;
      agentsService = null;
    });
    registerPicker(child, {
      path: 'minimax', name: 'MiniMax Code', provider: PROVIDER, allowNoWorkspace: true,
      describe: async (params) => {
        const force = params.get('refresh') === '1';
        if (!force && !hasExecutable(command)) {
          const cached = adapter.cachedModels();
          if (cached.length > 0) return { available: true, models: cached };
          return { available: false, models: [], error: 'missing' };
        }
        try {
          const models = await adapter.listModels(PROVIDER, { force });
          return { available: true, models };
        } catch (error) {
          const detail = [error?.message, error?.stderr].filter(Boolean).join('\n');
          const code = error?.code === 'ENOENT' || /ENOENT|not found/i.test(detail)
            ? 'missing'
            : /authentication required|not logged in|please sign in|sign in|unauthorized|login/i.test(detail)
              ? 'login'
              : 'models';
          return {
            available: code !== 'missing',
            models: [],
            error: code,
            errorMessage: error instanceof Error ? error.message : String(error),
          };
        }
      },
      async model({ model }) {
        const models = await adapter.listModels(PROVIDER);
        if (!models.some(entry => entry.id === model)) throw new Error('请选择可用的 MiniMax 模型。');
        return model;
      },
    });
  });

  // The picker and MiniMax continue to work without the SSH bridge installed.
  ctx.inject(['codexBridgeSessions', 'agents', 'workspaceRegistry'], (child) => {
    codexService = child.codexBridgeSessions;
    registerCodex(child, { activity, toolActivity: config.toolActivity });
    codexStatus = () => ({ available: true, connections: child.codexBridgeSessions.profiles().length });
    if (typeof child.codexBridgeSessions.onMetaChange === 'function') {
      child.effect(() => child.codexBridgeSessions.onMetaChange((detail) => {
        if (detail?.alias) activity.notifyAll({ codexAlias: detail.alias });
        else if (detail?.sessionId) activity.notify(detail.sessionId, { codex: true, contextOnly: detail.contextOnly });
        else activity.notifyAll();
      }));
    }
    child.effect(() => () => {
      codexStatus = () => ({ available: false, connections: 0 });
      codexService = null;
    });
  });

  void storePromise.then((store) => {
    loadedStore = store;
  });

  // Prune orphaned binding/activity files whose DSH sessions no longer exist.
  async function pruneOrphans() {
    if (disposed || typeof ctx.sessionPersistence?.list !== 'function') return;
    try {
      const stored = await ctx.sessionPersistence.list();
      if (!Array.isArray(stored)) return;
      const validIds = new Set(stored.map(item => item?.header?.id).filter(Boolean));
      // Keep any live in-memory sessions not yet flushed to disk.
      if (typeof agentsService?.list === 'function') {
        for (const item of agentsService.list()) {
          if (item?.session?.id) validIds.add(item.session.id);
        }
      }
      await activity.prune(validIds);
      await agyRoute?.pruneBindings(validIds);
      await claudeRoute?.pruneBindings(validIds);
      await codexCliRoute?.pruneBindings(validIds);
      await opencodeRoute?.pruneBindings(validIds);
      await customAcp?.pruneBindings(validIds);
      await codexService?.prune?.(validIds);
    } catch {
      // Pruning is best-effort housekeeping.
    }
  }

  ctx.effect(() => {
    const timer = setTimeout(() => { void pruneOrphans(); }, 15_000);
    timer.unref?.();
    return () => clearTimeout(timer);
  });

  ctx.effect(() => () => {
    disposed = true;
    liveMiniMax.clear();
    acp.stop();
    return activity.dispose();
  });

  // Mirroring needs the workspace registry, which some profiles (for example
  // the one-shot runner) do not register at all. Inject it optionally so the
  // model route still works there.
  const syncOnStart = config.syncOnStart !== false;
  ctx.inject(['workspaceRegistry'], (child) => {
    workspaces = child.workspaceRegistry;
    if (!syncOnStart) return;
    child.effect(() => {
      const timer = setTimeout(() => {
        if (disposed) return;
        syncQuietly('startup sync');
      }, 800);
      timer.unref?.();
      return () => clearTimeout(timer);
    });
  });
  ctx.on('ready', () => {
    if (disposed || !syncOnStart || workspaces === null || lastSync !== null) return;
    syncQuietly('startup sync');
  });

  // Status page endpoint.
  ctx.effect(() => ctx.connection.fetch.register({
    path: BASE + '/status',
    methods: ['GET'],
    requestBody: 'buffered',
    fetch: () => Promise.resolve(Response.json({
      ok: true,
      version: manifest.version,
      provider: PROVIDER,
      sessionRoot,
      watching,
      mirrors: Object.keys(loadedStore?.mirrors ?? {}).length,
      models: loadedStore?.catalog?.models?.length ?? 0,
      agents: {
        minimax: {
          available: hasExecutable(command) || (loadedStore?.catalog?.models?.length ?? 0) > 0,
          models: loadedStore?.catalog?.models?.length ?? 0,
        },
        codex: codexStatus(),
        antigravity: antigravityStatus(),
        claudeCode: claudeStatus(),
        codexCli: codexCliStatus(),
        opencode: opencodeStatus(),
        custom: customAcp?.status() ?? [],
      },
      lastSync: lastSync === null ? null : {
        at: lastSync.at,
        imported: lastSync.imported?.length ?? 0,
        updated: lastSync.updated?.length ?? 0,
        skipped: lastSync.skipped ?? 0,
        failed: lastSync.failed?.length ?? 0,
      },
      error: lastError,
    })),
  }));

  // Version probes run only on an explicit diagnostic request, never on
  // the settings card's recurring status poll.
  let probing;
  ctx.effect(() => ctx.connection.fetch.register({
    path: BASE + '/diagnostics',
    methods: ['GET'],
    requestBody: 'buffered',
    async fetch() {
      probing ??= diagnostics({
        command, config, directory: path.join(ctx.profileContext.dir, 'dsh-orac'), activity, bridge: codexService,
      }).finally(() => { probing = undefined; });
      return Response.json({ ok: true, ...await probing }, { headers: { 'Cache-Control': 'no-store' } });
    },
  }));

  // Snapshot order is shared by HTTP and SSE. Metadata lookups may finish
  // out of order, and a reloaded host starts a new sequence.
  const activityEpoch = randomUUID();
  let activityRevision = 0;
  async function buildActivityPayload(sessionId, compact = false, changes) {
    const revision = ++activityRevision;
    const fullMeta = !changes || changes.meta;
    const lookups = {
      antigravity: () => agyRoute?.sessionInfo(sessionId),
      codex: () => codexService?.info?.(sessionId, { skipModels: !fullMeta && !!changes?.knownAlias }),
      claudeCode: () => claudeRoute?.sessionInfo(sessionId),
      codexCli: () => codexCliRoute?.sessionInfo(sessionId),
      opencode: () => opencodeRoute?.sessionInfo(sessionId),
      custom: () => customAcp?.sessionInfo(sessionId),
    };
    const keys = fullMeta ? Object.keys(lookups) : [...changes.providers];
    const [snap, entries] = await Promise.all([
      !changes || changes.turns.size || changes.approvals
        ? activity.snapshot(sessionId, { compact, changes }) : { sessionId },
      Promise.all(keys.map(async key => {
        try { return [key, await lookups[key]() ?? null]; }
        catch { return [key, null]; }
      })),
    ]);
    return { ok: true, ...snap, activityEpoch, revision, meta: Object.fromEntries(entries) };
  }

  ctx.effect(() => ctx.connection.fetch.register({
    path: BASE + '/activity/detail',
    methods: ['GET'],
    requestBody: 'buffered',
    async fetch(request) {
      const params = new URL(request.url).searchParams;
      const id = params.get('sessionId');
      const turn = params.get('turn');
      const toolId = params.get('toolId');
      const snap = id && /^\d+$/.test(turn) && toolId ? await activity.snapshot(id) : null;
      const tool = snap?.turns[turn]?.tools.find(item => item.id === toolId);
      return Response.json(tool ? { ok: true, tool } : { ok: false }, {
        status: tool ? 200 : 404, headers: { 'Cache-Control': 'no-store' },
      });
    },
  }));

  // Structured tool cards, diffs, pending approval details & session metadata.
  ctx.effect(() => ctx.connection.fetch.register({
    path: BASE + '/activity',
    methods: ['GET'],
    requestBody: 'buffered',
    async fetch(request) {
      const headers = { 'Cache-Control': 'no-store' };
      try {
        const sessionId = new URL(request.url).searchParams.get('sessionId') ?? '';
        if (!sessionId) return Response.json({ ok: false, error: 'Missing sessionId.' }, { status: 400, headers });
        return Response.json(await buildActivityPayload(sessionId, new URL(request.url).searchParams.get('v') === '2'), { headers });
      } catch (error) {
        return Response.json({ ok: false, error: error instanceof Error ? error.message : String(error) }, { status: 400, headers });
      }
    },
  }));

  async function readJsonBody(request, maxBytes = 4096) {
    if (!/^application\/json(?:\s*;|$)/i.test(request.headers.get('content-type') ?? '')) {
      throw new Error('Expected JSON.');
    }
    const raw = await request.text();
    if (raw.length > maxBytes) throw new Error('Request too large.');
    return JSON.parse(raw);
  }

  ctx.effect(() => ctx.connection.fetch.register({
    path: BASE + '/quota/refresh',
    methods: ['POST'],
    requestBody: 'buffered',
    async fetch(request) {
      const headers = { 'Cache-Control': 'no-store' };
      try {
        const { sessionId, provider, automatic } = await readJsonBody(request);
        const route = provider === CODEX ? codexService : provider === CODEX_CLI ? codexCliRoute
          : provider === ANTIGRAVITY ? agyRoute : null;
        if (!sessionId || typeof sessionId !== 'string' || !route?.refreshQuota) throw new Error('额度查询不可用。');
        if (provider === ANTIGRAVITY) {
          const refreshed = await route.refreshQuota(sessionId, automatic !== true);
          // A cache hit has no SSE event. Return the same bounded snapshot on
          // the request so the initiating dock never has to wait for a push.
          const quota = (await route.sessionInfo(sessionId))?.quota;
          return Response.json({ ok: true, refreshed, activityEpoch, quota }, { headers });
        }
        const refreshed = await route.refreshQuota(sessionId);
        return Response.json({ ok: true, refreshed }, { headers });
      } catch {
        return Response.json({ ok: false, error: '无法刷新额度。' }, { status: 400, headers });
      }
    },
  }));

  const sseCleanups = new Set();

  // Real-time Server-Sent Events stream for live tool progress, diffs, approvals, and mode updates.
  ctx.effect(() => {
    const off = ctx.connection.fetch.register({
      path: BASE + '/events',
      methods: ['GET'],
      requestBody: 'buffered',
      fetch(request) {
        const sessionId = new URL(request.url).searchParams.get('sessionId') ?? '';
        if (!sessionId) {
          return Promise.resolve(Response.json({ ok: false, error: 'Missing sessionId.' }, { status: 400 }));
        }
        const compact = new URL(request.url).searchParams.get('v') === '2';
        const newBatch = () => ({ turns: new Map(), files: new Set(), providers: new Set() });
        let batch = newBatch();
        let sending = false;
        let queued = false;
        const encoder = new TextEncoder();
        let closed = false;
        let debounce = null;
        let keepalive = null;
        let unsubscribe = null;
        let codexAlias;
        let antigravityBound;
        let sentRevision = 0;
        let onAbort = null;
        let cleanup = null;

        const stream = new ReadableStream({
          start(controller) {
            cleanup = () => {
              if (closed) return;
              closed = true;
              sseCleanups.delete(cleanup);
              clearTimeout(debounce);
              clearInterval(keepalive);
              unsubscribe?.();
              if (onAbort) request.signal?.removeEventListener('abort', onAbort);
              try { controller.close(); } catch { /* already closed */ }
            };
            sseCleanups.add(cleanup);
            const push = () => {
              if (closed) return;
              // Each delta is based on the last successfully sent frame. Keep
              // accumulating new changes while metadata lookups are in flight.
              if (compact && sending) { queued = true; return; }
              sending = true;
              const changes = compact && sentRevision ? batch : undefined;
              if (changes) changes.knownAlias = changes.connection ? null : codexAlias;
              batch = newBatch();
              void buildActivityPayload(sessionId, compact, changes).then(payload => {
                if (closed || payload.revision <= sentRevision) return;
                if (changes) payload.baseRevision = sentRevision;
                const info = payload.meta.codex;
                if (changes?.knownAlias && !changes.meta && info?.alias === changes.knownAlias) {
                  // Existing v2 clients merge this partial record into the known
                  // binding. A context reading also leaves the host catalog intact.
                  payload.quotaOnly = true;
                  payload.meta.codex = {
                    rateLimits: info.rateLimits ?? null, rateLimitsReadAt: info.rateLimitsReadAt ?? null,
                    contextUsage: info.contextUsage ?? null,
                  };
                }
                sentRevision = payload.revision;
                if ('antigravity' in payload.meta) antigravityBound = !!payload.meta.antigravity;
                // A temporarily unavailable binding must be able to recover
                // on the next alias update, even while the session is idle.
                if (!payload.quotaOnly && 'codex' in payload.meta) {
                  codexAlias = payload.meta.codex?.alias
                    ?? (payload.agent && payload.agent !== CODEX ? null : undefined);
                }
                try {
                  controller.enqueue(encoder.encode(`event: activity\ndata: ${JSON.stringify(payload)}\n\n`));
                } catch {
                  cleanup();
                }
              }).catch(() => {
                if (compact) cleanup(); // Reconnect with a new full snapshot.
              }).finally(() => {
                sending = false;
                if (queued) { queued = false; push(); }
              });
            };
            const schedule = detail => {
              if (detail?.codexAlias && codexAlias !== undefined && detail.codexAlias !== codexAlias) return;
              if (detail?.antigravity && antigravityBound === false) return;
              if (compact) {
                if (detail?.turn != null) {
                  const key = String(detail.turn);
                  if (detail.files) batch.files.add(key);
                  if (!batch.turns.has(key)) batch.turns.set(key, new Set());
                  for (const id of detail.toolIds ?? []) batch.turns.get(key).add(id);
                }
                if (detail?.approvals) batch.approvals = true;
                if (detail?.codex && !detail.contextOnly) batch.connection = true;
                if (detail?.codexAlias || detail?.codex) batch.providers.add('codex');
                else if (detail?.codexCli) batch.providers.add('codexCli');
                else if (detail?.antigravity) batch.providers.add('antigravity');
                else if (!detail || detail.meta) batch.meta = true;
              }
              if (closed || debounce !== null) return;
              debounce = setTimeout(() => {
                debounce = null;
                push();
              }, 40);
              debounce.unref?.();
            };
            unsubscribe = activity.subscribe(sessionId, schedule);
            keepalive = setInterval(() => {
              if (closed) return;
              try { controller.enqueue(encoder.encode(': keepalive\n\n')); } catch { cleanup(); }
            }, 25_000);
            keepalive.unref?.();
            onAbort = cleanup;
            if (request.signal?.aborted || disposed) { cleanup(); return; }
            request.signal?.addEventListener('abort', onAbort, { once: true });
            push();
          },
          cancel() {
            if (cleanup) cleanup();
            else {
              closed = true;
              clearTimeout(debounce);
              clearInterval(keepalive);
              unsubscribe?.();
              if (onAbort) request.signal?.removeEventListener('abort', onAbort);
            }
          },
        });

        return Promise.resolve(new Response(stream, {
          status: 200,
          headers: {
            'Content-Type': 'text/event-stream; charset=utf-8',
            'Cache-Control': 'no-cache, no-transform',
            Connection: 'keep-alive',
          },
        }));
      },
    });
    return () => {
      off?.();
      for (const close of Array.from(sseCleanups)) close();
      sseCleanups.clear();
    };
  });

  // Switch execution mode for Antigravity, Claude Code CLI, Codex CLI, or a custom ACP session.
  ctx.effect(() => ctx.connection.fetch.register({
    path: BASE + '/session/mode',
    methods: ['POST'],
    requestBody: 'buffered',
    async fetch(request) {
      const headers = { 'Cache-Control': 'no-store' };
      try {
        const body = await readJsonBody(request);
        if (!body?.sessionId || typeof body.sessionId !== 'string') throw new Error('缺少会话 ID。');
        let result = null;
        if (agyRoute && await agyRoute.sessionInfo(body.sessionId)) {
          result = await agyRoute.setMode(body.sessionId, body.mode);
        } else if (claudeRoute && await claudeRoute.sessionInfo(body.sessionId)) {
          result = await claudeRoute.setMode(body.sessionId, body.mode);
        } else if (codexCliRoute && await codexCliRoute.sessionInfo(body.sessionId)) {
          result = await codexCliRoute.setMode(body.sessionId, body.mode);
        } else if (opencodeRoute && await opencodeRoute.sessionInfo(body.sessionId)) {
          result = await opencodeRoute.setMode(body.sessionId, body.mode);
        } else if (customAcp) {
          result = await customAcp.setMode(body.sessionId, body.mode);
        }
        if (!result) throw new Error('未找到支持模式切换的会话。');
        activity.notify(body.sessionId);
        return Response.json({ ok: true, ...result }, { headers });
      } catch (error) {
        return Response.json({ ok: false, error: error instanceof Error ? error.message : String(error) }, { status: 400, headers });
      }
    },
  }));

  // Switch model / reasoning effort strictly within an ORAC session's own agent,
  // without overwriting DSH's global default model.
  const isOracProvider = route => route === PROVIDER
    || route === CODEX
    || route === ANTIGRAVITY
    || route === CLAUDE_CODE
    || route === CODEX_CLI
    || route === OPENCODE
    || (typeof route === 'string' && route.startsWith('acp:'));

  async function resolveSessionProvider(agent, sessionId) {
    const events = typeof agent.session?.snapshotEvents === 'function' ? agent.session.snapshotEvents() : [];
    for (let i = events.length - 1; i >= 0; i -= 1) {
      const ev = events[i];
      if (ev?.type === 'model/selection' && typeof ev.data?.provider === 'string') return ev.data.provider;
      if (ev?.type === 'llm/request' && typeof ev.data?.config?.provider === 'string') return ev.data.config.provider;
    }
    if (agyRoute && await agyRoute.sessionInfo(sessionId).catch(() => null)) return ANTIGRAVITY;
    if (claudeRoute && await claudeRoute.sessionInfo(sessionId).catch(() => null)) return CLAUDE_CODE;
    if (codexCliRoute && await codexCliRoute.sessionInfo(sessionId).catch(() => null)) return CODEX_CLI;
    if (opencodeRoute && await opencodeRoute.sessionInfo(sessionId).catch(() => null)) return OPENCODE;
    if (codexService && await codexService.info?.(sessionId).catch(() => null)) return CODEX;
    const customInfo = await customAcp?.sessionInfo(sessionId).catch(() => null);
    if (customInfo?.provider) return customInfo.provider;
    return null;
  }

  ctx.effect(() => ctx.connection.fetch.register({
    path: BASE + '/session/model',
    methods: ['POST'],
    requestBody: 'buffered',
    async fetch(request) {
      const headers = { 'Cache-Control': 'no-store' };
      try {
        const body = await readJsonBody(request);
        const sessionId = typeof body?.sessionId === 'string' ? body.sessionId : '';
        const provider = typeof body?.provider === 'string' ? body.provider : '';
        const model = typeof body?.model === 'string' ? body.model : '';
        const reasoningEffort = typeof body?.reasoningEffort === 'string' && body.reasoningEffort
          ? body.reasoningEffort
          : undefined;
        if (!sessionId || !provider || !model) throw new Error('缺少会话 ID、助手或模型参数。');
        if (!isOracProvider(provider)) throw new Error('仅支持在 ORAC 助手会话内切换模型。');
        let agent = agentsService?.get?.(sessionId);
        if (!agent) {
          const controller = ctx.get?.('sessionController');
          if (typeof controller?.resolveAgent === 'function') {
            const found = await controller.resolveAgent(sessionId);
            if (found && !('error' in found)) agent = found.agent;
          }
        }
        if (!agent) throw new Error('未找到对应会话。');
        const ownerProvider = await resolveSessionProvider(agent, sessionId);
        if (ownerProvider !== provider) {
          throw new Error('该会话只能切换到所属助手支持的模型。');
        }
        if (provider === CODEX && codexService?.info) {
          const cInfo = await codexService.info(sessionId).catch(() => null);
          if (Array.isArray(cInfo?.availableModels) && cInfo.availableModels.length > 0
            && model !== 'codex' && !cInfo.availableModels.includes(model)) {
            throw new Error('当前绑定的 Codex 主机不支持该模型。');
          }
        }
        const resolved = await ctx.llm.resolveCallConfig({
          provider,
          model,
          ...(reasoningEffort !== undefined ? { reasoningEffort } : {}),
        });
        const selected = {
          provider: resolved?.provider ?? provider,
          model: resolved?.model ?? model,
          ...(resolved?.reasoningEffort !== undefined
            ? { reasoningEffort: resolved.reasoningEffort }
            : (reasoningEffort !== undefined ? { reasoningEffort } : {})),
        };
        if (typeof agent.model?.select === 'function') agent.model.select(selected);
        else if (typeof agentsService?.selectForNextRequest === 'function') agentsService.selectForNextRequest(agent, selected);
        else throw new Error('当前 DSH 版本不支持独立的会话模型，请更新 DSH。');
        activity.notify(sessionId);
        return Response.json({ ok: true, selected }, { headers });
      } catch (error) {
        return Response.json({ ok: false, error: error instanceof Error ? error.message : String(error) }, { status: 400, headers });
      }
    },
  }));

  const imports = new Set();
  function historyRoute(agent) {
    const route = agent === 'antigravity' ? agyRoute : agent === 'claude-code' ? claudeRoute
      : agent === 'codex-cli' ? codexCliRoute : null;
    if (!route) throw new Error('该助手暂不支持终端历史会话。');
    return route;
  }

  async function knownImports(agent, workspace) {
    const dir = path.join(ctx.profileContext.dir, 'dsh-orac', agent);
    return existingImports(dir, workspace.path, await ctx.sessionPersistence.list());
  }

  // Terminal sessions are scoped to the selected provider and workspace.
  ctx.effect(() => ctx.connection.fetch.register({
    path: BASE + '/history',
    methods: ['GET'],
    requestBody: 'buffered',
    async fetch(request) {
      const headers = { 'Cache-Control': 'no-store' };
      try {
        const params = new URL(request.url).searchParams;
        const agent = params.get('agent') || 'antigravity';
        const workspaceId = params.get('workspaceId') || '';
        const workspace = workspaces?.get?.(workspaceId);
        if (!workspace?.path) throw new Error('请先选择有效的工作区。');
        const route = historyRoute(agent);
        const [items, known] = await Promise.all([route.listHistory(workspace.path), knownImports(agent, workspace)]);
        const sessions = items.map(item => ({ ...item, imported: known.has(item.sessionId) }));
        return Response.json({ ok: true, sessions }, { headers });
      } catch (error) {
        return Response.json({ ok: false, error: error instanceof Error ? error.message : String(error) }, { status: 400, headers });
      }
    },
  }));

  // Bind the original terminal session ID. Never start a replacement thread.
  ctx.effect(() => ctx.connection.fetch.register({
    path: BASE + '/history/import',
    methods: ['POST'],
    requestBody: 'buffered',
    async fetch(request) {
      const headers = { 'Cache-Control': 'no-store' };
      let lock;
      try {
        const body = await readJsonBody(request);
        const workspace = workspaces?.get?.(body?.workspaceId);
        if (!workspace?.path) throw new Error('请先选择有效的工作区。');
        const agent = body.agent || 'antigravity';
        const route = historyRoute(agent);
        const externalId = body.externalId ?? body.agySessionId;
        if (typeof externalId !== 'string' || !externalId) throw new Error('缺少终端会话 ID。');
        const key = JSON.stringify([agent, externalId]);
        if (imports.has(key)) throw new Error('正在导入该会话，请稍后再试。');
        lock = key;
        imports.add(lock);
        const bound = (await knownImports(agent, workspace)).get(externalId);
        if (bound) {
          if (!workspace.sessionIds?.includes?.(bound)) await workspace.attachSession(bound);
          return Response.json({ ok: true, sessionId: bound, existing: true }, { headers });
        }
        if (agent === 'antigravity' && !(await route.listHistory(workspace.path)).some(s => s.sessionId === externalId)) {
          throw new Error('当前工作区中没有此 Antigravity 会话。');
        }
        const loaded = await route.loadHistory(externalId, workspace.path);
        const modelId = loaded.defaultModel || (agent === 'claude-code' ? 'claude-default'
          : agent === 'codex-cli' ? 'codex-cli-default' : 'agy-default');
        const version = await sessionFormatVersion(ctx.sessionPersistence);
        const dshSessionId = randomUUID();
        const header = {
          version,
          id: dshSessionId,
          createdAt: Date.now(),
          cwd: loaded.cwd,
          isSeeded: false,
        };
        const turns = loaded.turns.slice(-400);
        const events = [];
        let nextSeq = 0;
        let nextTime = Date.now();
        if (turns.length > 0) {
          const rendered = renderTurns({
            turns,
            startTurn: 1,
            startSeq: 0,
            startTime: Date.now() - turns.length * 1000,
            modelId,
            provider: route.provider,
            seedSystemMessage: true,
          });
          events.push(...rendered.events);
          nextSeq = rendered.nextSeq;
          nextTime = rendered.nextTime;
          const firstUserSeq = rendered.events.find(e => e.type === 'user/message')?.seq ?? 0;
          const chosenTitle = typeof body.title === 'string' && body.title.trim()
            ? body.title.trim().slice(0, 80)
            : titleFor(turns, route.name + ' 会话');
          events.push({ ...titleEvent(chosenTitle, firstUserSeq), seq: nextSeq++, time: nextTime++ });
        }
        events.push({ ...modelSelectionEvent(route.provider, modelId), seq: nextSeq++, time: nextTime++ });

        await route.bindExisting({
          sessionId: dshSessionId, externalId, agySessionId: externalId,
          workspace: loaded.cwd, defaultModel: loaded.defaultModel,
        });
        const handle = await ctx.sessionPersistence.create(header);
        try {
          await handle.append(events);
          await handle.flush();
        } finally {
          await handle.close();
        }
        await workspace.attachSession(dshSessionId);
        return Response.json({ ok: true, sessionId: dshSessionId }, { headers });
      } catch (error) {
        return Response.json({ ok: false, error: error instanceof Error ? error.message : String(error) }, { status: 400, headers });
      } finally {
        if (lock) imports.delete(lock);
      }
    },
  }));

  if (config.watchSessionStore !== false && hasExecutable(command)) {
    ctx.effect(() => {
      const handle = watchSessionStore(sessionRoot, () => {
        if (disposed) return;
        syncQuietly('watched sync');
      }, { log });
      watching = handle.active;
      return () => { watching = false; handle.close(); };
    });
  }

  const minutes = Number.isFinite(config.syncIntervalMinutes) ? Number(config.syncIntervalMinutes) : DEFAULT_SYNC_MINUTES;
  if (minutes > 0) {
    ctx.effect(() => {
      const timer = setInterval(() => {
        if (disposed) return;
        syncQuietly('scheduled sync');
      }, minutes * 60_000);
      timer.unref?.();
      return () => clearInterval(timer);
    });
  }

  const tools = ctx.tools;
  if (tools !== undefined && typeof tools.register === 'function') {
    ctx.effect(() => tools.register({
      name: 'minimax_sync',
      description:
        'Mirror MiniMax Code (mcode) conversations into DSH sessions and report what changed. '
        + 'Each conversation is stored once and later runs append only new turns.',
      parameters: { type: 'object', properties: {}, additionalProperties: false },
      output: {
        schema: { type: 'string' },
        render: (_args, value) => [{ type: 'text', text: String(value) }],
      },
      execute: async () => {
        const result = await sync();
        const lines = [
          'imported: ' + String(result.imported.length),
          'updated: ' + String(result.updated.length),
          'skipped: ' + String(result.skipped),
          'failed: ' + String(result.failed.length),
        ];
        for (const entry of result.failed) lines.push('- ' + entry.sessionId + ': ' + entry.message);
        return lines.join('\n');
      },
    }));
  }

  if (hasExecutable(command)) {
    void acp.initialize().catch((error) => {
      log('[minimax-code] ACP start failed: ' + (error instanceof Error ? error.message : String(error)));
    });
  }

  ctx.effect(() => () => {
    busySessions.clear();
    executableCache.clear();
  });
}

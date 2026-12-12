/**
 * dsh-orac — run MiniMax Code as a native DSH model route.
 *
 * Host half only. On load it mirrors `mcode acp` conversations into stored DSH
 * sessions (so they appear in their workspace), and registers the
 * `minimax-code` provider so an opened mirror keeps talking to MiniMax Code.
 */

import { existsSync, readdirSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { AcpClient } from './acp.js';
import { PROVIDER, createAdapter } from './adapter.js';
import { mirrorSessions } from './importer.js';
import { defaultSessionRoot } from './session-store.js';
import { watchSessionStore } from './watch.js';
import { PluginStore } from './store.js';

export const name = 'dsh-orac';

export const inject = ['llm', 'sessionPersistence', 'profileContext', 'tools', 'agentDefaultModel', 'connection'];

const BASE = '/api/dsh-orac';
const DEFAULT_MODEL = 'minimax/MiniMax-M4';
const DEFAULT_SYNC_MINUTES = 10;

/** Pick the `mcode` executable: configured, then nvm, then PATH. */
function resolveCommand(config) {
  if (typeof config.command === 'string' && config.command.length > 0) return config.command;
  const candidates = [];
  const nvmRoot = path.join(os.homedir(), '.nvm', 'versions', 'node');
  try {
    const versions = readdirSync(nvmRoot).sort().reverse();
    for (const version of versions) candidates.push(path.join(nvmRoot, version, 'bin', 'mcode'));
  } catch {
    // nvm is optional
  }
  candidates.push('/opt/homebrew/bin/mcode', '/usr/local/bin/mcode', '/usr/bin/mcode');
  for (const candidate of candidates) {
    if (existsSync(candidate)) return candidate;
  }
  return 'mcode';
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
  const command = resolveCommand(config);
  const permissionMode = typeof config.permissionMode === 'string' ? config.permissionMode : 'auto';

  const acp = new AcpClient({
    command,
    arguments: ['acp'],
    cwd: os.homedir(),
    log,
    onRequest: async (method, params) => {
      if (method === 'session/request_permission') {
        const options = Array.isArray(params?.options) ? params.options : [];
        const allow = options.find((option) => option?.kind === 'allow_always')
          ?? options.find((option) => option?.kind === 'allow_once')
          ?? options.find((option) => typeof option?.optionId === 'string');
        if (allow === undefined) return { outcome: { outcome: 'cancelled' } };
        return { outcome: { outcome: 'selected', optionId: allow.optionId } };
      }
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

  const adapter = createAdapter({
    acp,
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
        // Profiles without workspaces (for example the one-shot runner) still
        // get the model route; only conversation mirroring needs the registry.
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
    void sync().catch((error) => {
      lastError = error instanceof Error ? error.message : String(error);
      log('[dsh-orac] ' + reason + ' failed: ' + lastError);
    });
  }

  const registration = ctx.llm.registerAdapter([PROVIDER], adapter);
  void registration;

  void storePromise.then((store) => {
    loadedStore = store;
  });

  ctx.effect(() => () => {
    disposed = true;
    acp.stop();
  });

  // Mirroring needs the workspace registry, which some profiles (for example
  // the one-shot runner) do not register at all. Inject it optionally so the
  // model route still works there.
  ctx.inject(['workspaceRegistry'], (child) => {
    workspaces = child.workspaceRegistry;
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
    if (disposed || workspaces === null || lastSync !== null) return;
    syncQuietly('startup sync');
  });

  ctx.effect(() => ctx.connection.fetch.register({
    path: BASE + '/status',
    methods: ['GET'],
    requestBody: 'buffered',
    fetch: () => Promise.resolve(Response.json({
      ok: true,
      version: '0.3.1',
      provider: PROVIDER,
      sessionRoot,
      watching,
      mirrors: Object.keys(loadedStore?.mirrors ?? {}).length,
      models: loadedStore?.catalog?.models?.length ?? 0,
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

  if (config.watchSessionStore !== false) {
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

  void acp.initialize().catch((error) => {
    log('[minimax-code] ACP start failed: ' + (error instanceof Error ? error.message : String(error)));
  });

  // Exposed for diagnostics and tests; not part of the Cordis surface.
  ctx.effect(() => () => {
    busySessions.clear();
  });
}

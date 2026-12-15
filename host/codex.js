import { CODEX, createAgentAdapter, createSteerRegistry, preserveCodexFiles, registerPicker } from './route.js';

export { CODEX };
const defaultModel = { provider: CODEX, id: 'codex', name: 'VPS Codex', inputModalities: ['text', 'image'] };

function describeCodexModel(entry) {
  const efforts = Array.isArray(entry.efforts)
    ? entry.efforts.map(e => ({ id: e.id ?? e, name: e.label ?? e.name ?? String(e.id ?? e) }))
    : [];
  return {
    provider: CODEX,
    id: entry.id,
    name: entry.displayName || entry.name || entry.id,
    ...(entry.description ? { description: entry.description } : {}),
    inputModalities: ['text', 'image'],
    ...(efforts.length ? {
      reasoning: {
        efforts,
        ...(entry.defaultEffort ? { defaultEffort: entry.defaultEffort } : {}),
      },
    } : {}),
  };
}

export function codexAdapter(ctx, lifetime, extra = {}, steer = createSteerRegistry()) {
  const discovered = alias => {
    const raw = typeof ctx.codexBridgeSessions.models === 'function' ? ctx.codexBridgeSessions.models(alias) : [];
    return Array.isArray(raw) ? raw.filter(m => m && typeof m.id === 'string' && !m.hidden) : [];
  };

  return createAgentAdapter(ctx, lifetime, {
    provider: CODEX, name: 'VPS Codex', errorCode: 'CODEX_BRIDGE_ERROR',
    // Mid-turn steering needs the v2 session service; the adapter falls back
    // to the one-step-per-turn path when the bridge does not expose `steer`.
    steer: true,
    // Older bridges ignore unknown fields, so retain inline text for them.
    separateFiles: ctx.codexBridgeSessions.supportsFiles === true,
    async listModels() {
      if (!ctx.codexBridgeSessions.profiles().length) return [];
      const extras = discovered().map(describeCodexModel);
      return extras.length ? extras : [defaultModel];
    },
    async resolveModel(_provider, id) {
      if (id === defaultModel.id) return defaultModel;
      const found = discovered().find(m => m.id === id);
      if (found) return describeCodexModel(found);
      throw new Error('未知的 VPS Codex 路由。');
    },
    run({ sessionId, workspace, model, reasoningEffort, signal, text, images, files }, hooks) {
      return ctx.codexBridgeSessions.run({
        sessionId,
        workspace,
        ...(model && model !== defaultModel.id ? { model } : {}),
        ...(reasoningEffort ? { effort: reasoningEffort } : {}),
        signal,
        text,
        ...(files.length ? { files } : {}),
        images: images.map(image => ({
          dataUrl: 'data:' + image.mimeType + ';base64,' + image.data,
          ...(image.name ? { name: image.name } : {}),
        })),
      }, hooks);
    },
  }, { ...extra, steerRegistry: steer });
}

export function registerCodex(ctx, extra = {}) {
  const lifetime = new AbortController();
  ctx.effect(() => () => lifetime.abort());
  const steer = createSteerRegistry({
    onTurnEnd: (sessionId, turnNumber, status) => extra.activity?.finishTurn(sessionId, turnNumber, status, 'CODEX_BRIDGE_ERROR'),
  });
  ctx.effect(() => () => steer.clear());
  // The harness persists the steering message in its own inbox and claims it
  // at the next step boundary. Watching the session log never mutates it.
  if (typeof ctx.on === 'function') {
    // `global` is required: a session is a scope carrier, and a listener owned
    // by an enclosing (or unscoped) context must opt in to receive its events.
    ctx.on('session/event', (session, event) => steer.note(session?.id, event), { global: true });
    if (ctx.codexBridgeSessions.supportsFiles === true) ctx.on('llm/stream', preserveCodexFiles);
  }
  if (typeof ctx.codexBridgeSessions.onCatalogChange === 'function') {
    ctx.effect(() => ctx.codexBridgeSessions.onCatalogChange(() => {
      try { ctx.emit?.('llm/adapters-updated'); } catch { /* ignore */ }
    }));
  }
  ctx.llm.registerAdapter([CODEX], codexAdapter(ctx, lifetime.signal, extra, steer));
  registerPicker(ctx, {
    path: 'codex', provider: CODEX, name: 'VPS Codex',
    describe: () => ({ profiles: ctx.codexBridgeSessions.profiles() }),
    model({ profileId }) {
      if (!profileId || typeof profileId !== 'string') throw new Error('请先选择 VPS Codex 主机。');
      const profiles = ctx.codexBridgeSessions.profiles();
      const profile = Array.isArray(profiles) ? profiles.find(p => p.id === profileId) : undefined;
      const readCatalog = alias => {
        const raw = typeof ctx.codexBridgeSessions.models === 'function' ? ctx.codexBridgeSessions.models(alias) : [];
        return Array.isArray(raw) ? raw.filter(m => m && typeof m.id === 'string' && !m.hidden) : [];
      };
      const hostCatalog = profile?.alias ? readCatalog(profile.alias) : [];
      const catalog = hostCatalog.length ? hostCatalog : readCatalog();
      const preferred = (profile?.model && catalog.find(m => m.id === profile.model))
        || catalog.find(m => m.id === 'gpt-6.3-astra')
        || catalog.find(m => m.isDefault)
        || catalog[0];
      if (!preferred) return defaultModel.id;
      const described = describeCodexModel(preferred);
      const effortList = described.reasoning?.efforts ?? [];
      const effort = (profile?.effort && effortList.some(e => e.id === profile.effort) ? profile.effort : undefined)
        ?? described.reasoning?.defaultEffort;
      return { model: preferred.id, ...(effort ? { reasoningEffort: effort } : {}) };
    },
    prepare: options => ctx.codexBridgeSessions.bind(options),
  });
}

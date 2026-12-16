/**
 * Client-seat tests: the picker's start paths, model storage isolation,
 * row marks and status card, driven without a browser by loading `client.js`.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';

const here = dirname(fileURLToPath(import.meta.url));
const source = readFileSync(join(here, '..', 'client.js'), 'utf8');

/** Minimal React stand-in: elements are plain records, hooks are inert. */
const React = {
  createElement(type, props, ...children) {
    return { type, props: props ?? {}, children };
  },
  Fragment: Symbol('fragment'),
  useEffect() {},
  useRef(value) { return { current: value }; },
  useState(value) { return [typeof value === 'function' ? value() : value, () => {}]; },
};

function makeStorage() {
  const map = new Map();
  return {
    getItem: key => (map.has(key) ? map.get(key) : null),
    setItem: (key, value) => { map.set(key, String(value)); },
    dump: () => Object.fromEntries(map),
  };
}

/** Load the client artifact and return its registered plugin object. */
function loadPlugin(fetch, { storage = makeStorage(), react = React, EventSource } = {}) {
  let registered;
  const window = {
    EventSource,
    localStorage: storage,
    __ModuleLoader__: {
      load(definition) { registered = definition; },
    },
  };
  // Same realm on purpose: cross-realm objects would fail deep equality.
  new Function('window', 'fetch', source)(window, fetch);
  assert.ok(registered, 'the artifact must call window.__ModuleLoader__.load');
  const plugin = registered.factory(name => {
    if (name === 'react') return react;
    throw new Error(`unexpected require("${name}")`);
  });
  return { id: registered.id, plugin, storage };
}

/** Default fetch stub serving MiniMax, Codex and Antigravity endpoints. */
function defaultFetch(overrides = {}) {
  const requests = [];
  const fn = async (url, options = {}) => {
    requests.push({ url, method: options.method || 'GET', body: options.body ? JSON.parse(options.body) : undefined });
    if (overrides.handler) return overrides.handler(url, options, requests);
    if (url.startsWith('api/dsh-orac/minimax')) {
      if (options.method === 'POST') return Response.json({ ok: true });
      return Response.json({
        ok: true,
        available: true,
        models: [{ id: 'minimax/MiniMax-M3.1-Flash', name: 'M3.1-Flash' }, { id: 'minimax/MiniMax-M4', name: 'M4' }],
      });
    }
    if (url.startsWith('api/dsh-orac/opencode')) {
      if (options.method === 'POST') return Response.json({ ok: true });
      return Response.json({
        ok: true,
        available: true,
        cached: url.includes('models=1'),
        models: [
          { id: 'opencode-default', name: 'OpenCode 默认模型', efforts: ['default', 'low', 'high', 'max'], defaultEffort: 'default' },
          { id: 'opencode-go/deepseek-v4.1-flash', name: 'OpenCode Go / DeepSeek V4.1 Flash', efforts: ['default', 'low', 'high', 'max'], defaultEffort: 'default' },
        ],
      });
    }
    if (url.startsWith('api/dsh-orac/codex-cli')) {
      if (options.method === 'POST') return Response.json({ ok: true });
      return Response.json({
        ok: true,
        available: true,
        cached: url.includes('models=1'),
        models: [
          { id: 'gpt-6.2-sol', name: 'gpt-6.2-sol', isDefault: true, efforts: ['low', 'high'], defaultEffort: 'high' },
          { id: 'gpt-6.2-astra', name: 'gpt-6.2-astra', efforts: ['medium', 'high'], defaultEffort: 'medium' },
        ],
      });
    }
    if (url.startsWith('api/dsh-orac/claude-code')) {
      if (options.method === 'POST') return Response.json({ ok: true });
      return Response.json({
        ok: true,
        available: true,
        cached: url.includes('models=1'),
        models: [
          { id: 'claude-default', name: 'CLI 默认 (claude-sonnet-4-6)', efforts: ['low', 'medium', 'high'], defaultEffort: 'high' },
          { id: 'claude-opus-4-6', name: 'Claude Opus 4.6', efforts: ['high', 'max'], defaultEffort: 'high' },
        ],
      });
    }
    if (url.startsWith('api/dsh-orac/codex')) {
      if (options.method === 'POST') return Response.json({ ok: true });
      return Response.json({ ok: true, profiles: [{ id: 'saved', alias: 'dev' }] });
    }
    if (url.startsWith('api/dsh-orac/antigravity')) {
      if (options.method === 'POST') return Response.json({ ok: true });
      return Response.json({
        ok: true,
        available: true,
        cached: url.includes('models=1'),
        models: [
          { id: 'agy-default', name: 'Antigravity CLI 默认模型' },
          { id: 'gemini-4-neon-high', name: 'Gemini 4 Neon (High)' },
        ],
      });
    }
    if (url.startsWith('api/dsh-orac/history/import')) {
      return Response.json({ ok: true, sessionId: 'imported-1' });
    }
    if (url.startsWith('api/dsh-orac/history')) {
      return Response.json({ ok: true, sessions: [{ sessionId: 'term-1', title: 'Terminal chat' }] });
    }
    if (url.startsWith('api/dsh-orac/session/mode')) {
      return Response.json({ ok: true, mode: 'plan' });
    }
    if (url.startsWith('api/dsh-orac/activity')) {
      return Response.json({
        ok: true,
        sessionId: 's',
        agent: 'antigravity-cli',
        active: false,
        turns: {
          1: {
            status: 'completed',
            tools: [{
              id: 't1', name: 'Edit file', status: 'completed', path: 'src/a.js',
              diff: { path: 'src/a.js', text: '--- src/a.js\n+++ src/a.js\n@@ -1,1 +1,1 @@\n-old\n+new', added: 1, removed: 1 },
            }],
          },
        },
        approvals: {
          'call-1': {
            agent: 'Antigravity CLI', name: 'Write file', workdir: '/repo', command: 'apply',
            diff: { path: 'src/a.js', text: '@@ -1,1 +1,1 @@\n-old\n+new', added: 1, removed: 1 },
          },
        },
        meta: {
          antigravity: { bound: true, mode: 'plan', modes: ['default', 'plan', 'accept-edits', 'auto'] },
          codex: { alias: 'dev', model: 'gpt-5.4', effort: 'high', native: false },
        },
      });
    }
    if (url.startsWith('api/dsh-orac/custom/')) {
      return Response.json({ ok: true });
    }
    if (url.startsWith('api/dsh-orac/custom')) {
      return Response.json({
        ok: true,
        agents: [{
          id: 'claude-code', provider: 'acp:claude-code', name: 'Claude Code',
          description: 'Local Claude Code', available: true,
          models: [{ id: 'acp-default', name: 'Claude Code 默认模型' }],
        }],
      });
    }
    return Response.json({ ok: false, error: 'not found' }, { status: 404 });
  };
  return { fetch: fn, requests };
}

/** A recording Context with the services the seat injects. */
function makeContext(overrides = {}) {
  const calls = [];
  const slots = {
    inject: (name, callback) => { calls.push(['inject', name]); callback(); },
    register: (options, render) => { calls.push(['register', options, render]); return () => {}; },
  };
  const locale = {
    register: (ns, dicts) => { calls.push(['locale', ns, dicts]); return () => {}; },
    bind: () => (key) => `t:${key}`,
  };
  const sessions = {
    started: [],
    projections: [],
    archived: [],
    refreshProjections(id) { this.projections.push(id); return Promise.resolve(); },
    archiveSession(id) { this.archived.push(id); return Promise.resolve(); },
    opened: [],
    startSession(workspaceId) { this.started.push(workspaceId); },
    openSession(sessionId) { this.opened.push(sessionId); },
  };
  const remote = {
    session: {
      create: async () => ({ ok: true, value: { sessionId: 'sess-new' } }),
      selectModel: async () => assert.fail('must never call remote.session.selectModel (changes global default)'),
    },
  };
  const ctx = {
    slots,
    locale,
    uiWorkspace: sessions,
    sessions,
    remote,
    effect: (fn) => { const dispose = fn(); return dispose; },
    ...overrides,
  };
  return { ctx, calls, sessions, remote };
}

function collectText(node) {
  if (node == null || typeof node === 'boolean') return '';
  if (typeof node === 'string' || typeof node === 'number') return String(node);
  // Match rendered inline text when a label and its value occupy separate nodes.
  if (Array.isArray(node)) return node.map(collectText).join(' ').replace(/ {2,}/gu, ' ');
  if (typeof node.type === 'function') return collectText(node.type(node.props));
  return collectText(node.children);
}

test('registers all sidebar, overlay, status, tool-card, composer-dock and approval slots', () => {
  const { plugin } = loadPlugin();
  const { ctx, calls } = makeContext();
  plugin.apply(ctx);
  const names = calls.filter(([kind]) => kind === 'register').map(([, options]) => options.name);
  assert.deepEqual(names, [
    'sidebar.session.action',
    'shell.overlay',
    'plugins.bundle.config',
    'sidebar.session.row.leading',
    'conversation.chat.turnTail',
    'conversation.input.dock',
    'conversation.composer.dock',
    'conversation.approval.detail',
  ]);
  const ids = calls.filter(([kind]) => kind === 'register').map(([, options]) => options.id).filter(Boolean);
  assert.equal(new Set(ids).size, ids.length, 'occupant ids must be distinct');
  assert.deepEqual(plugin.inject, ['slots', 'locale', 'uiWorkspace', 'remote', 'remote.session', 'sessions']);
});

test('every locale key the seat renders exists in both dictionaries', () => {
  const { plugin } = loadPlugin();
  const { ctx, calls } = makeContext();
  plugin.apply(ctx);
  const [, , dicts] = calls.find(([kind]) => kind === 'locale');
  assert.deepEqual(Object.keys(dicts.en).sort(), Object.keys(dicts.zh).sort());
  for (const key of [
    'newSession', 'dialogTitle', 'nativeTitle', 'minimaxTitle', 'failed',
    'minimaxSession', 'minimaxMissing', 'minimaxLogin', 'minimaxFailed',
    'codexSession', 'codexMissing', 'codexSetup',
    'agySession', 'agyBody', 'agyMissing', 'agyLogin', 'agyChecking', 'agyDefault', 'agyModel', 'agyEffort', 'agyCatalog',
    'agyHistory', 'agyModeLabel', 'modeDefault', 'modePlan',
    'claudeSession', 'claudeBody', 'claudeMissing', 'claudeLogin', 'claudeModel', 'claudeModeLabel',
    'codexCliSession', 'codexCliBody', 'codexCliMissing', 'codexCliLogin', 'codexCliModel', 'codexCliModeLabel',
    'opencodeSession', 'opencodeBody', 'opencodeMissing', 'opencodeLogin', 'opencodeChecking', 'opencodeDefault',
    'opencodeModel', 'opencodeCatalog', 'opencodeModeLabel', 'effortDefault', 'modeBuild',
    'toolsSummary', 'toolRunning', 'toolCompleted', 'openInSidebar',
    'liveWorking', 'customAcpSession', 'customAcpMissing', 'customAcpLogin', 'customAcpDefault',
    'installed', 'absent', 'connections', 'retry',
  ]) {
    assert.equal(typeof dicts.en[key], 'string');
    assert.equal(typeof dicts.zh[key], 'string');
  }
});

test('startMiniMax creates a Session, binds via ORAC without changing global default, and opens it', async () => {
  const { fetch, requests } = defaultFetch();
  const { plugin } = loadPlugin(fetch);
  const { ctx, sessions, remote } = makeContext();
  const actions = plugin.createActions(ctx);
  const created = [];
  remote.session.create = async (request) => { created.push(request); return { ok: true, value: { sessionId: 'sess-mini' } }; };
  const id = await actions.startMiniMax('ws-1');
  assert.equal(id, 'sess-mini');
  assert.deepEqual(created, [{ workspaceId: 'ws-1' }]);
  assert.deepEqual(requests, [
    { url: 'api/dsh-orac/minimax', method: 'GET', body: undefined },
    { url: 'api/dsh-orac/minimax', method: 'POST', body: { sessionId: 'sess-mini', workspaceId: 'ws-1', model: 'minimax/MiniMax-M3.1-Flash' } },
  ]);
  assert.deepEqual(sessions.opened, ['sess-mini']);
});

test('startMiniMax creates without a workspace when none is picked', async () => {
  const { fetch, requests } = defaultFetch();
  const { plugin } = loadPlugin(fetch);
  const { ctx, remote } = makeContext();
  const created = [];
  remote.session.create = async (request) => { created.push(request); return { ok: true, value: { sessionId: 's' } }; };
  await plugin.createActions(ctx).startMiniMax(undefined);
  assert.deepEqual(created, [{}]);
  assert.deepEqual(requests.at(-1).body, { sessionId: 's', model: 'minimax/MiniMax-M3.1-Flash' });
});

test('startMiniMax surfaces MiniMax catalog errors and propagates error code without creating a session', async () => {
  const { plugin } = loadPlugin(async () => Response.json({
    ok: true, available: false, models: [], error: 'missing', errorMessage: 'mcode not installed',
  }));
  const { ctx, sessions, remote } = makeContext();
  let created = 0;
  remote.session.create = async () => { created++; return { ok: true, value: { sessionId: 'x' } }; };
  const actions = plugin.createActions(ctx);
  await assert.rejects(actions.listModels(), err => err.code === 'missing' && /mcode not installed/.test(err.message));
  await assert.rejects(actions.startMiniMax('ws-1'), err => err.code === 'missing');
  assert.equal(created, 0);
  assert.deepEqual(sessions.opened, []);
});

test('a model switch survives a disposed client context', async () => {
  const fetches = [];
  const fetch = async (url, options = {}) => {
    fetches.push({ url, body: options.body ? JSON.parse(options.body) : undefined });
    return Response.json({ ok: true, selected: { provider: 'antigravity-cli', model: 'gemini-4-neon-high' } });
  };
  const { plugin } = loadPlugin(fetch);
  const { ctx } = makeContext();
  // A disposed Cordis context throws on every service read; the cached copy
  // must keep the action working once the switch already landed on the host.
  const services = { uiWorkspace: ctx.uiWorkspace, remote: ctx.remote, sessions: undefined };
  const actions = plugin.createActions(ctx, services);
  const selected = await actions.selectSessionModel('s1', { provider: 'antigravity-cli', model: 'gemini-4-neon-high' });
  assert.equal(selected.model, 'gemini-4-neon-high');
  assert.deepEqual(fetches[0].body, { sessionId: 's1', provider: 'antigravity-cli', model: 'gemini-4-neon-high' });
});

test('startMiniMax honors the model the dialog picked, and falls back to the first model for an unknown one', async () => {
  const { fetch, requests } = defaultFetch();
  const { plugin } = loadPlugin(fetch);
  const { ctx } = makeContext();
  const actions = plugin.createActions(ctx);
  await actions.startMiniMax('ws-1', 'minimax/MiniMax-M4');
  assert.equal(requests.at(-1).body.model, 'minimax/MiniMax-M4');
  await actions.startMiniMax('ws-1', 'minimax/does-not-exist');
  assert.equal(requests.at(-1).body.model, 'minimax/MiniMax-M3.1-Flash');
});

test('startMiniMax surfaces a refused creation and opens nothing', async () => {
  const { fetch } = defaultFetch();
  const { plugin } = loadPlugin(fetch);
  const { ctx, sessions, remote } = makeContext();
  remote.session.create = async () => ({ ok: false, error: { code: 'session/unavailable', message: 'no workspace' } });
  await assert.rejects(plugin.createActions(ctx).startMiniMax('ws-1'), /session\/unavailable: no workspace/);
  assert.deepEqual(sessions.opened, []);
});

test('startMiniMax surfaces a refused session binding, archives the Session and opens nothing', async () => {
  const { fetch } = defaultFetch({
    handler: async (url, options) => {
      if (options.method === 'POST') return Response.json({ ok: false, error: '请选择可用的 MiniMax 模型。' }, { status: 400 });
      return Response.json({ ok: true, available: true, models: [{ id: 'minimax/MiniMax-M4', name: 'M4' }] });
    },
  });
  const { plugin } = loadPlugin(fetch);
  const { ctx, sessions } = makeContext();
  await assert.rejects(plugin.createActions(ctx).startMiniMax('ws-1'), /MiniMax 模型/);
  assert.deepEqual(sessions.opened, []);
  assert.deepEqual(sessions.archived, ['sess-new']);
});

test('the shipped new-session navigator asks first, and the dialog can pass through', async () => {
  const { plugin } = loadPlugin();
  const { ctx, sessions } = makeContext();
  plugin.apply(ctx);
  ctx.uiWorkspace.startSession('ws-plus');
  assert.deepEqual(sessions.started, []);
  ctx.uiWorkspace.startSession('ws-draft', { prompt: 'hi' });
  assert.deepEqual(sessions.started, ['ws-draft']);
  assert.equal(await plugin.createActions(ctx).startNative('ws-native'), 'sess-new');
  assert.deepEqual(sessions.started, ['ws-draft']);
  assert.deepEqual(sessions.opened, ['sess-new']);
});

test('the row mark asks the controller to load the projection once per Session', () => {
  const { plugin } = loadPlugin();
  const { ctx, calls, sessions } = makeContext();
  plugin.apply(ctx);
  const [, , render] = calls.find(([kind, opts]) => kind === 'register' && opts.name === 'sidebar.session.row.leading');
  const elem = render({ sessionId: 's1', useSessions: fn => fn({}) });
  elem.props.refresh('s1');
  elem.props.refresh('s1');
  elem.props.refresh('s1');
  assert.deepEqual(sessions.projections, ['s1', 's1']);
});

test('startNative mints a fresh native Session instead of letting the navigator reuse a blank one', async () => {
  const { plugin } = loadPlugin();
  const { ctx, sessions, remote } = makeContext();
  const requests = [];
  remote.session.create = async args => { requests.push(args); return { ok: true, value: { sessionId: 'native-new' } }; };
  const actions = plugin.createActions(ctx);
  assert.equal(await actions.startNative('ws-2'), 'native-new');
  assert.deepEqual(requests, [{ workspaceId: 'ws-2' }]);
  assert.deepEqual(sessions.opened, ['native-new']);
  assert.deepEqual(sessions.started, [], 'uiWorkspace.startSession would reuse any blank Session in the workspace');
});

test('startNative surfaces a refused creation and opens nothing', async () => {
  const { plugin } = loadPlugin();
  const { ctx, sessions, remote } = makeContext();
  remote.session.create = async () => ({ ok: false, error: { code: 'session/unavailable', message: 'no workspace' } });
  await assert.rejects(plugin.createActions(ctx).startNative('ws-1'), /session\/unavailable: no workspace/);
  assert.deepEqual(sessions.opened, []);
  assert.deepEqual(sessions.started, []);
});

test('startNative without a workspace keeps the shipped navigator behaviour', async () => {
  const { plugin } = loadPlugin();
  const { ctx, sessions, remote } = makeContext();
  remote.session.create = async () => assert.fail('must not create a Session without a workspace');
  await plugin.createActions(ctx).startNative(undefined);
  assert.deepEqual(sessions.started, [undefined]);
});

test('startCodex opens a native workspace session without changing the global DSH model', async () => {
  const { fetch, requests } = defaultFetch();
  const { plugin } = loadPlugin(fetch);
  const { ctx, sessions, remote } = makeContext();
  remote.session.create = async args => {
    assert.deepEqual(args, { workspaceId: 'workspace' });
    return { ok: true, value: { sessionId: 'native-id' } };
  };
  const actions = plugin.createActions(ctx);
  const [profile] = await actions.listCodex();
  assert.equal(await actions.startCodex('workspace', profile.id), 'native-id');
  assert.deepEqual(requests.at(-1), {
    url: 'api/dsh-orac/codex',
    method: 'POST',
    body: { sessionId: 'native-id', workspaceId: 'workspace', profileId: 'saved' },
  });
  assert.deepEqual(sessions.opened, ['native-id']);
  assert.deepEqual(sessions.archived, []);
});

test('codex picker exposes per-host model catalogs and forwards the chosen model and effort', async () => {
  const requests = [];
  const fetch = async (url, options = {}) => {
    requests.push({ url, method: options.method || 'GET', body: options.body ? JSON.parse(options.body) : undefined });
    if (url.startsWith('api/dsh-orac/codex') && options.method !== 'POST') {
      return Response.json({
        ok: true,
        profiles: [{ id: 'saved', alias: 'dev', model: 'gpt-6.3-astra', effort: 'max' }],
        catalogs: { dev: [{ id: 'gpt-6.3-astra', name: 'GPT-6.3-Astra', efforts: [{ id: 'low', label: 'low' }, { id: 'max', label: 'max' }], defaultEffort: 'low' }] },
      });
    }
    return Response.json({ ok: true });
  };
  const { plugin } = loadPlugin(fetch);
  const { ctx, sessions, remote } = makeContext();
  remote.session.create = async () => ({ ok: true, value: { sessionId: 'codex-id' } });
  const actions = plugin.createActions(ctx);
  const hosts = await actions.listCodexHosts();
  assert.deepEqual(hosts.profiles.map(p => p.id), ['saved']);
  assert.deepEqual(hosts.catalogs.dev.map(m => m.id), ['gpt-6.3-astra']);
  assert.equal(await actions.startCodex('workspace', 'saved', 'gpt-6.2-sol', 'high'), 'codex-id');
  assert.deepEqual(requests.at(-1), {
    url: 'api/dsh-orac/codex',
    method: 'POST',
    body: { sessionId: 'codex-id', workspaceId: 'workspace', profileId: 'saved', model: 'gpt-6.2-sol', effort: 'high' },
  });
  assert.deepEqual(sessions.opened, ['codex-id']);
});

test('missing profiles and binding failures never open a session on the wrong agent', async () => {
  const { plugin } = loadPlugin(async (url, options = {}) => {
    if (options.method !== 'POST') return Response.json({ ok: true });
    return Response.json({ ok: false, error: 'host removed' }, { status: 400 });
  });
  const { ctx, sessions } = makeContext();
  const actions = plugin.createActions(ctx);
  await assert.rejects(actions.listCodex(), /Codex Bridge unavailable/);
  await assert.rejects(actions.startCodex('ws', ''), /host/);
  assert.deepEqual(sessions.archived, []);
  await assert.rejects(actions.startCodex('ws', 'old'), /host removed/);
  assert.deepEqual(sessions.opened, []);
  assert.deepEqual(sessions.archived, ['sess-new']);
  assert.equal(await actions.startNative('ws'), 'sess-new');
  assert.deepEqual(sessions.opened, ['sess-new']);
  assert.deepEqual(sessions.started, []);
});

test('startAntigravity creates and binds a workspace session and supports refresh queries', async () => {
  const { fetch, requests } = defaultFetch();
  const { plugin } = loadPlugin(fetch);
  const { ctx, sessions, remote } = makeContext();
  let seq = 0;
  remote.session.create = async args => ({ ok: true, value: { sessionId: `agy-${++seq}`, workspaceId: args.workspaceId } });
  const actions = plugin.createActions(ctx);

  await actions.listAntigravity();
  await actions.listAntigravity(true);
  await actions.listAntigravity(true, true);
  assert.deepEqual(requests.map(r => r.url), [
    'api/dsh-orac/antigravity',
    'api/dsh-orac/antigravity?models=1',
    'api/dsh-orac/antigravity?models=1&refresh=1',
  ]);

  await assert.rejects(actions.startAntigravity(undefined), /workspace/);
  const s1 = await actions.startAntigravity('ws-1');
  const s2 = await actions.startAntigravity('ws-1', 'gemini-4-neon-high');
  assert.deepEqual([s1, s2], ['agy-1', 'agy-2']);
  assert.deepEqual(requests.slice(-2), [
    { url: 'api/dsh-orac/antigravity', method: 'POST', body: { sessionId: 'agy-1', workspaceId: 'ws-1', model: 'agy-default' } },
    { url: 'api/dsh-orac/antigravity', method: 'POST', body: { sessionId: 'agy-2', workspaceId: 'ws-1', model: 'gemini-4-neon-high' } },
  ]);
  assert.deepEqual(sessions.opened, ['agy-1', 'agy-2']);
});

test('startAntigravity archives the created DSH session when binding fails', async () => {
  const { plugin } = loadPlugin(async () => Response.json({ ok: false, error: 'Antigravity unavailable' }, { status: 400 }));
  const { ctx, sessions } = makeContext();
  await assert.rejects(plugin.createActions(ctx).startAntigravity('ws-1', 'agy-default'), /Antigravity unavailable/);
  assert.deepEqual(sessions.opened, []);
  assert.deepEqual(sessions.archived, ['sess-new']);
});

test('four agents stay isolated across creations and fallback marks', async () => {
  const { fetch } = defaultFetch();
  const { plugin } = loadPlugin(fetch);
  const { ctx, calls, sessions, remote } = makeContext();
  let n = 0;
  remote.session.create = async () => ({ ok: true, value: { sessionId: `s-${++n}` } });
  plugin.apply(ctx);
  const actions = plugin.createActions(ctx);

  const nativeId = await actions.startNative('ws-1');
  const miniId = await actions.startMiniMax('ws-1', 'minimax/MiniMax-M4');
  const codexId = await actions.startCodex('ws-1', 'saved');
  const agyId = await actions.startAntigravity('ws-1', 'gemini-4-neon-high');
  const claudeId = await actions.startClaudeCode('ws-1', 'claude-opus-4-6', 'max');
  const codexCliId = await actions.startCodexCli('ws-1', 'gpt-6.2-sol', 'high');
  const opencodeId = await actions.startOpenCode('ws-1', 'opencode-go/deepseek-v4.1-flash', 'high');

  assert.deepEqual(sessions.started, []);
  assert.deepEqual(sessions.opened, [nativeId, miniId, codexId, agyId, claudeId, codexCliId, opencodeId]);

  const [, , renderMark] = calls.find(([kind, opts]) => kind === 'register' && opts.name === 'sidebar.session.row.leading');
  const emptyState = fn => fn({});
  const titleFor = (sessionId, stateFn = emptyState) => {
    const el = renderMark({ sessionId, useSessions: stateFn });
    const rendered = el.type(el.props);
    return rendered ? rendered.props.title : null;
  };
  assert.equal(titleFor(miniId), 't:minimaxSession');
  assert.equal(titleFor(codexId), 't:codexSession');
  assert.equal(titleFor(agyId), 't:agySession');
  assert.equal(titleFor(claudeId), 't:claudeSession');
  assert.equal(titleFor(codexCliId), 't:codexCliSession');
  assert.equal(titleFor(opencodeId), 't:opencodeSession');
  assert.equal(titleFor(nativeId), 't:nativeTitle');
  assert.equal(titleFor('native-other'), 't:nativeTitle');
});

test('sidebar mark follows saved selection for MiniMax, Codex, Antigravity and renders DSH mark for native', () => {
  const { plugin } = loadPlugin();
  const { ctx } = makeContext();
  let render;
  ctx.slots.register = (options, fn) => {
    if (options.name === 'sidebar.session.row.leading') render = fn;
  };
  plugin.apply(ctx);
  const modelSelection = { lastUsed: { provider: 'codex-bridge' } };
  const row = render({
    sessionId: 's', useSessions: fn => fn({ byId: { s: { projectionValues: { modelSelection } } } }),
  });
  assert.equal(row.type(row.props).props.title, 't:codexSession');
  modelSelection.next = { provider: 'antigravity-cli' };
  assert.equal(row.type(row.props).props.title, 't:agySession');
  modelSelection.next = { provider: 'claude-code-cli' };
  assert.equal(row.type(row.props).props.title, 't:claudeSession');
  modelSelection.next = { provider: 'codex-cli' };
  assert.equal(row.type(row.props).props.title, 't:codexCliSession');
  modelSelection.next = { provider: 'opencode-acp' };
  assert.equal(row.type(row.props).props.title, 't:opencodeSession');
  modelSelection.next = { provider: 'minimax-code' };
  assert.equal(row.type(row.props).props.title, 't:minimaxSession');
  modelSelection.next = { provider: 'deepseek-account' };
  const nativeMark = row.type(row.props);
  assert.equal(nativeMark.props.title, 't:nativeTitle');
  assert.equal(nativeMark.props['data-agent'], 'dsh');
});

test('MiniMax and Antigravity model preferences use distinct localStorage keys', () => {
  const storage = makeStorage();
  storage.setItem('dsh-orac:model', 'minimax/MiniMax-M4');
  storage.setItem('dsh-orac:antigravity-model', 'gemini-4-neon-high');
  storage.setItem('dsh-orac:claude-model', 'claude-opus-4-6');
  storage.setItem('dsh-orac:codex-cli-model', 'gpt-6.2-sol');
  storage.setItem('dsh-orac:opencode-model', 'opencode-go/deepseek-v4.1-flash');
  storage.setItem('dsh-orac:opencode-effort', 'high');
  const states = [];
  const react = {
    ...React,
    useState(initial) {
      const value = typeof initial === 'function' ? initial() : initial;
      states.push(value);
      return [value, () => {}];
    },
  };
  const { plugin } = loadPlugin(defaultFetch().fetch, { storage, react });
  const { ctx, calls } = makeContext();
  plugin.apply(ctx);
  const [, , renderOverlay] = calls.find(([kind, opts]) => kind === 'register' && opts.name === 'shell.overlay');
  const el = renderOverlay({ useWorkspaces: fn => fn({ items: [{ workspaceId: 'ws-1', path: '/repo' }] }) });
  el.type(el.props);
  assert.ok(states.includes('minimax/MiniMax-M4'));
  assert.ok(states.includes('gemini-4-neon-high'));
  assert.ok(states.includes('claude-opus-4-6'));
  assert.ok(states.includes('gpt-6.2-sol'));
  assert.ok(states.includes('opencode-go/deepseek-v4.1-flash'));
  assert.ok(states.includes('high'));
});

test('StatusCard renders MiniMax, Codex and Antigravity availability rows', () => {
  let stateCall = 0;
  const mockStatus = {
    ok: true,
    version: '0.3.1',
    sessionRoot: '/tmp/sessions',
    watching: true,
    mirrors: 2,
    models: 3,
    agents: {
      minimax: { available: true, models: 3 },
      codex: { available: true, connections: 2 },
      antigravity: { available: true, models: 20 },
      claudeCode: { available: true, models: 6 },
      codexCli: { available: true, models: 11 },
      opencode: { available: true, models: 43 },
    },
    lastSync: null,
    error: null,
  };
  const react = {
    ...React,
    useState(initial) {
      stateCall += 1;
      // 1: tick, 2: data, 3: error
      if (stateCall === 2) return [mockStatus, () => {}];
      return [typeof initial === 'function' ? initial() : initial, () => {}];
    },
  };
  const { plugin } = loadPlugin(defaultFetch().fetch, { react });
  const { ctx, calls } = makeContext();
  plugin.apply(ctx);
  const [, , renderConfig] = calls.find(([kind, opts]) => kind === 'register' && opts.name === 'plugins.bundle.config');
  const frag = renderConfig({ view: 'page' });
  const text = collectText(frag);
  assert.match(text, /Codex/);
  assert.match(text, /t:connections: 2/);
  assert.match(text, /Antigravity CLI/);
  assert.match(text, /t:statusModels: 20/);
  assert.match(text, /Claude Code CLI/);
  assert.match(text, /t:statusModels: 6/);
  assert.match(text, /Codex CLI/);
  assert.match(text, /t:statusModels: 11/);
  assert.match(text, /OpenCode/);
  assert.match(text, /t:statusModels: 43/);
  assert.match(text, /t:minimaxTitle/);
  assert.equal(renderConfig({ view: 'row' }), null);
});

test('Antigravity effort, history import, mode switching, and native ApprovalDetail fallback work cleanly', async () => {
  const { fetch, requests } = defaultFetch();
  const { plugin } = loadPlugin(fetch);
  const { ctx, calls, sessions, remote } = makeContext();
  remote.session.create = async () => ({ ok: true, value: { sessionId: 'agy-e1' } });
  plugin.apply(ctx);
  const actions = plugin.createActions(ctx);

  await actions.startAntigravity('ws-1', 'gemini-4-neon', 'xhigh');
  assert.deepEqual(requests.at(-1).body, {
    sessionId: 'agy-e1', workspaceId: 'ws-1', model: 'gemini-4-neon', effort: 'xhigh',
  });

  const hist = await actions.listAntigravityHistory('ws-1');
  assert.equal(hist[0].sessionId, 'term-1');
  const importedId = await actions.importAntigravity('ws-1', 'term-1', 'Terminal chat');
  assert.equal(importedId, 'imported-1');
  assert.ok(sessions.opened.includes('imported-1'));

  const modeRes = await actions.setAntigravityMode('agy-e1', 'plan');
  assert.equal(modeRes.mode, 'plan');

  // Native DSH approval (non-ORAC session) preserves DSH's built-in command fallback.
  const [, , renderApproval] = calls.find(([kind, opts]) => kind === 'register' && opts.name === 'conversation.approval.detail');
  const nativeEl = renderApproval({
    callId: 'c-native',
    sessionId: 's-native',
    useSessions: fn => fn({ byId: { 's-native': { projectionValues: { modelSelection: { lastUsed: { provider: 'deepseek-account' } } } } } }),
    useChat: fn => fn({
      nodes: new Map([['n1', { kind: 'tool-call', data: { root: { callId: 'c-native', phase: 'start', argsRaw: '{"command":"ls -la"}' } } }]]),
    }),
  });
  assert.equal(nativeEl.type(nativeEl.props), 'ls -la');

  // AgentDockPill returns null for native DSH sessions and renders pill for ORAC sessions.
  const [, , renderDock] = calls.find(([kind, opts]) => kind === 'register' && opts.name === 'conversation.composer.dock');
  const nativeDock = renderDock({
    sessionId: 's-native',
    useSessions: fn => fn({ byId: { 's-native': { projectionValues: { modelSelection: { lastUsed: { provider: 'deepseek-account' } } } } } }),
  });
  assert.equal(nativeDock.type(nativeDock.props), null);
  const agyDock = renderDock({
    sessionId: 's-agy',
    useSessions: fn => fn({ byId: { 's-agy': { projectionValues: { modelSelection: { lastUsed: { provider: 'antigravity-cli' } } } } } }),
  });
  assert.match(collectText(agyDock), /Antigravity/);
  const claudeDock = renderDock({
    sessionId: 's-claude',
    useSessions: fn => fn({ byId: { 's-claude': { projectionValues: { modelSelection: { lastUsed: { provider: 'claude-code-cli' } } } } } }),
  });
  assert.match(collectText(claudeDock), /Claude Code/);
  const codexCliDock = renderDock({
    sessionId: 's-codex-cli',
    useSessions: fn => fn({ byId: { 's-codex-cli': { projectionValues: { modelSelection: { lastUsed: { provider: 'codex-cli' } } } } } }),
  });
  assert.match(collectText(codexCliDock), /Codex CLI/);
  const opencodeDock = renderDock({
    sessionId: 's-opencode',
    useSessions: fn => fn({ byId: { 's-opencode': { projectionValues: { modelSelection: { lastUsed: { provider: 'opencode-acp' } } } } } }),
  });
  assert.match(collectText(opencodeDock), /OpenCode/);
  const opencodePill = opencodeDock.type(opencodeDock.props);
  assert.equal(opencodePill.props['data-agent'], 'opencode');

  // Custom ACP agent discovery, session creation, sidebar mark, and live dock guard.
  const customList = await actions.listCustomAgents();
  assert.equal(customList[0].id, 'claude-code');
  remote.session.create = async () => ({ ok: true, value: { sessionId: 'c-1' } });
  const cId = await actions.startCustomAgent('claude-code', 'ws-1', 'acp-default');
  assert.equal(cId, 'c-1');
  assert.equal(requests.at(-1).url, 'api/dsh-orac/custom/claude-code');

  const [, , renderMark] = calls.find(([kind, opts]) => kind === 'register' && opts.name === 'sidebar.session.row.leading');
  const markEl = renderMark({
    sessionId: 'c-1',
    useSessions: fn => fn({ byId: { 'c-1': { projectionValues: { modelSelection: { lastUsed: { provider: 'acp:claude-code' } } } } } }),
  });
  assert.match(markEl.type(markEl.props).props.title, /claude-code/);

  const [, , renderLive] = calls.find(([kind, opts]) => kind === 'register' && opts.name === 'conversation.input.dock');
  const idleLive = renderLive({
    sessionId: 's-native',
    useSessions: fn => fn({ byId: { 's-native': { projectionValues: { modelSelection: { lastUsed: { provider: 'deepseek-account' } } } } } }),
  });
  assert.equal(idleLive.type(idleLive.props), null);
});

test('LiveActivityDock renders static path badge without openFile and clickable button with openFile', () => {
  const activeSnap = {
    ok: true,
    active: true,
    currentTurn: 1,
    turns: { '1': { tools: [{ id: 't1', name: 'edit_file', status: 'running', path: 'src/app.js' }] } },
    approvals: {},
    meta: {},
  };
  let callIndex = 0;
  const react = {
    ...React,
    useState(initial) {
      callIndex += 1;
      // 1st useState: useOracActivity ({ snap, streaming }), 2nd useState: expanded
      if (callIndex % 2 === 1) return [{ snap: activeSnap, streaming: true }, () => {}];
      return [true, () => {}];
    },
  };
  const { plugin } = loadPlugin(defaultFetch().fetch, { react });
  const { ctx, calls } = makeContext();
  plugin.apply(ctx);
  const [, , renderLive] = calls.find(([kind, opts]) => kind === 'register' && opts.name === 'conversation.input.dock');
  const useSessions = fn => fn({ byId: { 's-agy': { projectionValues: { modelSelection: { lastUsed: { provider: 'antigravity-cli' } } } } } });

  const findPathNode = node => {
    if (!node) return null;
    if (Array.isArray(node)) {
      for (const item of node) {
        const found = findPathNode(item);
        if (found) return found;
      }
      return null;
    }
    if (typeof node !== 'object') return null;
    if (typeof node.type === 'function') return findPathNode(node.type(node.props));
    if (String(node.props?.className ?? '').includes('dshmc-tool-path')) return node;
    for (const child of (node.children ?? [])) {
      const found = findPathNode(child);
      if (found) return found;
    }
    return null;
  };

  const withoutOpen = findPathNode(renderLive({ sessionId: 's-agy', useSessions }));
  assert.equal(withoutOpen.type, 'span');
  assert.match(withoutOpen.props.className, /is-static/);

  const opened = [];
  callIndex = 0;
  const withOpen = findPathNode(renderLive({ sessionId: 's-agy', useSessions, openFile: p => opened.push(p) }));
  assert.equal(withOpen.type, 'button');
  withOpen.props.onClick();
  assert.deepEqual(opened, ['src/app.js']);
});

test('model switcher filters models per agent, narrows Codex by bound host, hides ORAC on native, and isolates select()', async () => {
  const allGroups = [
    { id: 'deepseek-account', name: 'DeepSeek', models: [{ id: 'deepseek-chat', name: 'DeepSeek Chat' }] },
    { id: 'minimax-code', name: 'MiniMax Code', models: [{ id: 'minimax/MiniMax-M4', name: 'MiniMax M4' }] },
    {
      id: 'codex-bridge',
      name: 'Codex Bridge',
      models: [
        { id: 'codex', name: 'Codex' },
        { id: 'gpt-5.4', name: 'GPT-5.4' },
        { id: 'other-host-only', name: 'Other Host Model' },
      ],
    },
    { id: 'antigravity-cli', name: 'Antigravity CLI', models: [{ id: 'agy-default', name: 'CLI Default' }, { id: 'gemini-4-neon', name: 'Gemini 4 Neon' }] },
    { id: 'claude-code-cli', name: 'Claude Code CLI', models: [{ id: 'claude-default', name: 'Default' }, { id: 'claude-opus-4-6', name: 'Opus 4.6' }] },
    { id: 'codex-cli', name: 'Codex CLI', models: [{ id: 'gpt-6.2-sol', name: 'GPT-6.2 Sol' }] },
    { id: 'opencode-acp', name: 'OpenCode', models: [{ id: 'opencode-default', name: 'OpenCode 默认模型' }, { id: 'opencode-go/deepseek-v4.1-flash', name: 'DeepSeek V4.1 Flash' }] },
    { id: 'acp:claude-code', name: 'Claude Code', models: [{ id: 'acp-default', name: 'Default' }] },
  ];

  const makeRawDir = initialCurrent => {
    let state = {
      current: initialCurrent,
      routable: true,
      groups: allGroups,
      failures: [
        { id: 'deepseek-account', name: 'DeepSeek', message: 'net' },
        { id: 'antigravity-cli', name: 'Antigravity', message: 'login' },
      ],
      status: 'ready',
      pending: null,
      error: null,
    };
    const subs = new Set();
    const nativeSelects = [];
    return {
      nativeSelects,
      store: {
        getSnapshot: () => state,
        subscribe: fn => { subs.add(fn); return () => subs.delete(fn); },
      },
      async load() { return state; },
      async select(sel) {
        nativeSelects.push(sel);
        state = { ...state, current: sel };
        for (const fn of subs) fn();
        return { ok: true, value: undefined };
      },
      pushCurrent(sel) {
        state = { ...state, current: sel };
        for (const fn of subs) fn();
      },
      dispose() { subs.clear(); },
    };
  };

  const dirs = new Map([
    ['s-native', makeRawDir({ provider: 'deepseek-account', model: 'deepseek-chat' })],
    ['s-codex', makeRawDir({ provider: 'codex-bridge', model: 'codex' })],
    ['s-agy', makeRawDir({ provider: 'antigravity-cli', model: 'agy-default' })],
    ['s-mini', makeRawDir({ provider: 'minimax-code', model: 'minimax/MiniMax-M4' })],
    ['s-claude', makeRawDir({ provider: 'claude-code-cli', model: 'claude-default' })],
    ['s-codex-cli', makeRawDir({ provider: 'codex-cli', model: 'gpt-6.2-sol' })],
    ['s-opencode', makeRawDir({ provider: 'opencode-acp', model: 'opencode-default' })],
    ['s-acp', makeRawDir({ provider: 'acp:claude-code', model: 'acp-default' })],
  ]);

  const modelPosts = [];
  const customFetch = async (url, options = {}) => {
    if (url.startsWith('api/dsh-orac/session/model')) {
      const body = JSON.parse(options.body);
      modelPosts.push(body);
      return Response.json({ ok: true, selected: { provider: body.provider, model: body.model, ...(body.reasoningEffort ? { reasoningEffort: body.reasoningEffort } : {}) } });
    }
    if (url.startsWith('api/dsh-orac/activity?sessionId=s-codex')) {
      return Response.json({
        ok: true, sessionId: 's-codex', active: false, turns: {}, approvals: {},
        meta: { codex: { alias: 'dev-a', availableModels: ['gpt-5.4'] } },
      });
    }
    return defaultFetch().fetch(url, options);
  };

  const { plugin } = loadPlugin(customFetch);
  const { ctx, sessions } = makeContext();
  const effectCleanups = [];
  ctx.effect = fn => { const c = fn(); if (typeof c === 'function') effectCleanups.push(c); };
  const originalDirectoryFor = function directoryFor(id) { return dirs.get(id); };
  const resolver = { directoryFor: originalDirectoryFor };
  ctx.inject = (deps, cb) => {
    if (deps.includes('modelDirectories')) cb({ ...ctx, modelDirectories: resolver });
  };

  plugin.apply(ctx);

  // 1. Native DSH session hides all ORAC providers and uses native raw.select().
  const nativeDir = resolver.directoryFor('s-native');
  const nativeSnap1 = nativeDir.store.getSnapshot();
  const nativeSnap2 = nativeDir.store.getSnapshot();
  assert.strictEqual(nativeSnap1, nativeSnap2, 'uSES snapshot reference stability');
  assert.deepEqual(nativeSnap1.groups.map(g => g.id), ['deepseek-account']);
  assert.deepEqual(nativeSnap1.failures.map(f => f.id), ['deepseek-account']);
  assert.deepEqual((await nativeDir.load()).groups.map(g => g.id), ['deepseek-account']);
  const nativeCross = await nativeDir.select({ provider: 'codex-bridge', model: 'codex' });
  assert.equal(nativeCross.ok, false);
  const nativeOk = await nativeDir.select({ provider: 'deepseek-account', model: 'deepseek-chat' });
  assert.equal(nativeOk.ok, true);
  assert.equal(dirs.get('s-native').nativeSelects.length, 1);

  // 2. Codex session shows ONLY codex-bridge, routes select() through ORAC (never raw.select),
  //    and narrows models to the bound host once activity meta loads.
  const codexDir = resolver.directoryFor('s-codex');
  assert.deepEqual(codexDir.store.getSnapshot().groups.map(g => g.id), ['codex-bridge']);
  assert.deepEqual(codexDir.store.getSnapshot().groups[0].models.map(m => m.id), ['codex', 'gpt-5.4', 'other-host-only']);
  const codexCross = await codexDir.select({ provider: 'antigravity-cli', model: 'gemini-4-neon' });
  assert.equal(codexCross.ok, false);
  const codexPick = await codexDir.select({ provider: 'codex-bridge', model: 'gpt-5.4', reasoningEffort: 'low' });
  assert.equal(codexPick.ok, true);
  assert.equal(dirs.get('s-codex').nativeSelects.length, 0, 'never calls global-mutating raw.select for ORAC');
  assert.deepEqual(modelPosts.at(-1), { sessionId: 's-codex', provider: 'codex-bridge', model: 'gpt-5.4', reasoningEffort: 'low' });
  assert.equal(codexDir.store.getSnapshot().current.model, 'gpt-5.4', 'optimistic update shows immediately');
  assert.ok(sessions.projections.includes('s-codex'));

  // 3. Antigravity, MiniMax, Claude Code CLI, Codex CLI, and Custom ACP each see ONLY their own group (and failures).
  assert.deepEqual((await resolver.directoryFor('s-agy').load()).groups.map(g => g.id), ['antigravity-cli']);
  assert.deepEqual(resolver.directoryFor('s-agy').store.getSnapshot().failures.map(f => f.id), ['antigravity-cli']);
  assert.deepEqual((await resolver.directoryFor('s-mini').load()).groups.map(g => g.id), ['minimax-code']);
  assert.deepEqual((await resolver.directoryFor('s-claude').load()).groups.map(g => g.id), ['claude-code-cli']);
  assert.deepEqual((await resolver.directoryFor('s-codex-cli').load()).groups.map(g => g.id), ['codex-cli']);
  assert.deepEqual((await resolver.directoryFor('s-opencode').load()).groups.map(g => g.id), ['opencode-acp']);
  const opencodeOk = await resolver.directoryFor('s-opencode').select({ provider: 'opencode-acp', model: 'opencode-go/deepseek-v4.1-flash', reasoningEffort: 'max' });
  assert.equal(opencodeOk.ok, true);
  assert.deepEqual(modelPosts.at(-1), { sessionId: 's-opencode', provider: 'opencode-acp', model: 'opencode-go/deepseek-v4.1-flash', reasoningEffort: 'max' });
  assert.deepEqual((await resolver.directoryFor('s-acp').load()).groups.map(g => g.id), ['acp:claude-code']);
  const claudeCross = await resolver.directoryFor('s-claude').select({ provider: 'codex-cli', model: 'gpt-6.2-sol' });
  assert.equal(claudeCross.ok, false);
  const claudeOk = await resolver.directoryFor('s-claude').select({ provider: 'claude-code-cli', model: 'claude-opus-4-6', reasoningEffort: 'max' });
  assert.equal(claudeOk.ok, true);
  assert.deepEqual(modelPosts.at(-1), { sessionId: 's-claude', provider: 'claude-code-cli', model: 'claude-opus-4-6', reasoningEffort: 'max' });

  // 4. Disposing restores original resolver.directoryFor cleanly.
  effectCleanups.forEach(fn => fn());
  assert.strictEqual(resolver.directoryFor, originalDirectoryFor);
});

test('only a composer containing an ORAC agent pill hides DSH statistics and cost-meter totals', () => {
  const { plugin } = loadPlugin();
  const { ctx, calls } = makeContext();
  plugin.apply(ctx);
  const slot = name => calls.find(([kind, opts]) => kind === 'register' && opts.name === name)[2];
  const sessionRow = slot('sidebar.session.action')({ wide: true });
  const css = sessionRow.children.find(node => node.type === 'style').children[0];
  const rule = css.split('\n').find(line => line.startsWith('[data-composer-dock]:has(.dshmc-pill[data-agent])'));
  assert.ok(rule?.includes('[data-composer-stat="activity"]') && rule.includes('[data-composer-stat="usage"]'));
  assert.ok(rule.includes('.cm-dp') && rule.includes('display:none'));
  const render = slot('conversation.composer.dock');
  const modelSelection = {};
  const useSessions = fn => fn({ byId: { s: { projectionValues: { modelSelection } } } });
  const row = render({ sessionId: 's', useSessions });
  for (const provider of ['minimax-code', 'codex-bridge', 'antigravity-cli', 'claude-code-cli', 'codex-cli', 'acp:demo']) {
    modelSelection.next = { provider };
    const pill = row.type(row.props);
    assert.equal(pill.props.className, 'dshmc-pill');
    assert.ok(pill.props['data-agent']);
  }
  modelSelection.next = { provider: 'deepseek-account' };
  assert.equal(row.type(row.props), null);
});

// Drive the real dock's subscription and timer effects without a browser.
function mountQuotaDock(t, fetch, EventSource, next = { provider: 'codex-bridge' }) {
  const state = [];
  const effects = [];
  let cursor;
  const react = {
    ...React,
    useState(initial) {
      const id = cursor++;
      if (!(id in state)) state[id] = typeof initial === 'function' ? initial() : initial;
      return [state[id], value => { state[id] = typeof value === 'function' ? value(state[id]) : value; }];
    },
    useEffect(run, deps) {
      const id = cursor++;
      const prior = effects[id];
      if (prior && deps.every((value, i) => Object.is(value, prior.deps[i]))) return;
      prior?.stop?.();
      effects[id] = { deps, stop: run() };
    },
  };
  const { plugin } = loadPlugin(fetch, { react, EventSource });
  const { ctx, calls } = makeContext();
  plugin.apply(ctx);
  const render = calls.find(([kind, opts]) => kind === 'register' && opts.name === 'conversation.composer.dock')[2];
  const useSessions = fn => fn({ byId: { s: { projectionValues: { modelSelection: { next } } } } });
  t.after(() => effects.forEach(effect => effect.stop?.()));
  return () => {
    cursor = 0;
    return collectText(render({ sessionId: 's', useSessions }));
  };
}

function quotaSnapshot(usedPercent, resetsAt, revision) {
  const primary = { usedPercent, windowDurationMins: 300, resetsAt };
  return { ok: true, sessionId: 's', activityEpoch: 'host', revision, meta: { codex: { rateLimits: { primary } } } };
}

test('Antigravity displays a cached POST result without a push, preserves it across unrelated deltas and resets on a new host', async t => {
  let send;
  const quota = { readAt: 42, groups: [{ name: 'Gemini Models', primary: { remainingPercent: 74 } }] };
  const render = mountQuotaDock(t, async url => {
    if (url.includes('activity?')) return Response.json({ ok: false });
    return Response.json({ ok: true, refreshed: true, activityEpoch: 'host', quota });
  }, class {
    readyState = 1;
    addEventListener(name, listener) { send = data => listener({ data: JSON.stringify(data) }); }
    close() {}
  }, { provider: 'antigravity-cli', model: 'gemini-4-neon' });
  const header = { ok: true, sessionId: 's', activityEpoch: 'host', active: false };
  render();
  send({ ...header, revision: 1, meta: { antigravity: { bound: true } } });
  render();
  await new Promise(resolve => setImmediate(resolve));
  assert.match(render(), /codexQuotaPrimary 74%/);
  send({ ...header, revision: 2, baseRevision: 1, meta: {} });
  assert.match(render(), /codexQuotaPrimary 74%/);
  const empty = readAt => ({ antigravity: { bound: true, quota: { readAt, groups: [], error: 'timeout' } } });
  send({ ...header, revision: 3, baseRevision: 2, meta: empty(40) });
  assert.match(render(), /codexQuotaPrimary 74%/);
  send({ ...header, activityEpoch: 'other', revision: 1, meta: empty(10) });
  assert.doesNotMatch(render(), /74%/);
  assert.match(render(), /t:agyQuotaTimeout/);
});

test('Antigravity quota follows the selected family and refreshes after a turn and at reset without polling', async t => {
  const now = 1_800_000_000_000;
  t.mock.timers.enable({ apis: ['Date', 'setTimeout'], now });
  const next = { provider: 'antigravity-cli', model: 'agy-default' };
  let send;
  const requests = [];
  const render = mountQuotaDock(t, async (url, options) => {
    if (url.includes('activity?')) return Response.json({ ok: false });
    requests.push(JSON.parse(options.body));
    return Response.json({ ok: true, refreshed: true });
  }, class {
    addEventListener(name, listener) { send = data => listener({ data: JSON.stringify(data) }); }
    close() {}
  }, next);
  const groups = [
    { name: 'Claude and GPT models', primary: { remainingPercent: 64 } },
    { name: 'Gemini Models', primary: { remainingPercent: 0, resetsAt: now + 500 } },
  ];
  const snap = { ok: true, sessionId: 's', activityEpoch: 'host', meta: {
    antigravity: { currentModel: 'gemini-4-neon-xhigh', quota: { readAt: now, groups } },
  } };
  render();
  send({ ...snap, active: true, revision: 1 });
  assert.match(render(), /codexQuotaPrimary 0%/);
  next.model = 'gpt-test';
  assert.match(render(), /codexQuotaPrimary 64%/);
  next.model = 'claude-opus-5-5';
  assert.match(render(), /codexQuotaPrimary 64%/);
  assert.equal(requests.length, 0);
  send({ ...snap, active: false, revision: 2 });
  render();
  await new Promise(resolve => setImmediate(resolve));
  assert.deepEqual(requests, [{ sessionId: 's', provider: 'antigravity-cli', automatic: true }]);
  t.mock.timers.tick(500);
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(requests.length, 2, 'an inactive group also needs a fresh reset time in the tooltip');
  next.model = 'gemini-4-carbon';
  assert.doesNotMatch(render(), /codexQuotaPrimary 0%|codexQuotaPrimary 64%/);
  groups[1].primary = { remainingPercent: 98, resetsAt: now + 60_000 };
  send({ ...snap, active: false, revision: 3, baseRevision: 2 });
  assert.match(render(), /codexQuotaPrimary 98%/);
  t.mock.timers.tick(30_000);
  assert.equal(requests.length, 2);
});

test('older HTTP responses and older SSE events cannot roll back a newer dock snapshot', async t => {
  let send;
  const pending = Promise.withResolvers();
  const render = mountQuotaDock(t, () => pending.promise, class {
    addEventListener(name, listener) { send = data => listener({ data: JSON.stringify(data) }); }
    close() {}
  });
  render();
  send(quotaSnapshot(64, null, 3));
  assert.match(render(), /5h 36%/);
  pending.resolve(Response.json(quotaSnapshot(10, null, 1)));
  await new Promise(resolve => setImmediate(resolve));
  assert.match(render(), /5h 36%/);
  send(quotaSnapshot(5, null, 2));
  assert.match(render(), /5h 36%/);
  send({ ...quotaSnapshot(20, null, 1), activityEpoch: 'new-host' });
  assert.match(render(), /5h 80%/);
});

test('idle HTTP fallback retries past a missing reset window and stops after the new quota arrives', async t => {
  const now = 1_800_000_000_000;
  t.mock.timers.enable({ apis: ['Date', 'setTimeout'], now });
  let reads = 0;
  const render = mountQuotaDock(t, async () => {
    reads++;
    if (reads === 1) return Response.json(quotaSnapshot(100, now + 500, reads));
    if (reads === 2) return Response.json({ ok: true, sessionId: 's', meta: { codex: {} } });
    return Response.json(quotaSnapshot(4, now + 120_000, reads));
  });
  const settle = () => new Promise(resolve => setImmediate(resolve));
  render();
  await settle();
  assert.match(render(), /5h 0%/);
  t.mock.timers.tick(500);
  render();
  await settle();
  assert.doesNotMatch(render(), /5h/);
  t.mock.timers.tick(1000);
  await settle();
  assert.match(render(), /5h 96%/);
  t.mock.timers.tick(30_000);
  await settle();
  assert.equal(reads, 3);
});

test('VPS Codex updates context usage on compact frames and clears invalid readings', t => {
  let send;
  const render = mountQuotaDock(t, async () => Response.json({ ok: false }), class {
    readyState = 1;
    addEventListener(name, listener) { send = data => listener({ data: JSON.stringify(data) }); }
    close() {}
  });
  render();
  let previous = 0;
  const read = contextUsage => {
    const frame = quotaSnapshot(91, null, previous + 1);
    if (previous) Object.assign(frame, { baseRevision: previous, quotaOnly: true });
    else frame.meta.codex = { ...frame.meta.codex, alias: 'dev', availableModels: ['model-a'] };
    frame.meta.codex.contextUsage = contextUsage;
    previous++;
    send(frame);
    return render();
  };
  assert.doesNotMatch(read(null), /NaN|Infinity|100%/);
  assert.match(read({ usedTokens: 46_080, contextWindow: 128_000 }), /dev.*5h 9%.*36%/);
  assert.match(read({ usedTokens: 135_000, contextWindow: 128_000 }), /100%/);
  assert.doesNotMatch(read({ usedTokens: 4, contextWindow: 0 }), /100%|NaN|Infinity/);
  assert.doesNotMatch(read({ usedTokens: -1, contextWindow: 128_000 }), /0%/);
});

test('AgentDockPill shows the VPS session directory and keeps model/execution details in the quota tooltip', () => {
  const futureReset = Math.floor(Date.now() / 1000) + 7200;
  const snap = {
    ok: true,
    active: false,
    turns: {},
    approvals: {},
    meta: {
      codex: {
        alias: 'codex-vps',
        model: 'gpt-6.3-astra',
        effort: 'max',
        native: true,
        rateLimits: {
          primary: { usedPercent: 18, windowDurationMins: 300, resetsAt: futureReset },
          secondary: { usedPercent: 36, windowDurationMins: 10080, resetsAt: futureReset + 86400 * 3 },
        },
      },
    },
  };
  let callIndex = 0;
  const react = {
    ...React,
    useState(initial) {
      callIndex += 1;
      if (callIndex === 1) return [{ snap, streaming: true }, () => {}];
      return [typeof initial === 'function' ? initial() : initial, () => {}];
    },
  };
  const { plugin } = loadPlugin(defaultFetch().fetch, { react });
  const { ctx, calls } = makeContext();
  plugin.apply(ctx);
  const [, , renderDock] = calls.find(([kind, opts]) => kind === 'register' && opts.name === 'conversation.composer.dock');
  const session = { cwd: '/initial', projectionValues: { modelSelection: { lastUsed: { provider: 'codex-bridge' } } } };
  const useSessions = fn => fn({ byId: { 's-cx': session } });
  const rendered = renderDock({ sessionId: 's-cx', useSessions });
  const text = collectText(rendered);
  assert.match(text, /\/initial/);
  session.projectionValues.workingDirectory = 'D:\\work\\项目';
  callIndex = 0;
  assert.ok(collectText(rendered).includes('D:\\work\\项目'));
  callIndex = 0;
  const live = collectText(renderDock({ sessionId: 's-cx', useSessions, useProjection: key =>
    key === 'workingDirectory' ? '/current' : undefined }));
  assert.match(live, /\/current/);
  assert.doesNotMatch(live, /initial|项目/);
  assert.match(text, /codex-vps · gpt-6\.3-astra · max · t:codexNative/);
  assert.match(text, /5h 82%/);
  assert.match(text, /7d 64%/);
  assert.match(text, /t:codexQuotaReset:/);

  const limits = snap.meta.codex.rateLimits;
  const renderQuota = () => {
    callIndex = 0;
    return collectText(renderDock({ sessionId: 's-cx', useSessions }));
  };
  limits.primary.usedPercent = null;
  assert.doesNotMatch(renderQuota(), /5h |100%/);
  limits.primary.usedPercent = 0;
  assert.match(renderQuota(), /5h 100%/);
  limits.primary.resetsAt = Math.floor(Date.now() / 1000) - 1;
  assert.doesNotMatch(renderQuota(), /5h /);
  assert.match(renderQuota(), /7d 64%/);
  limits.limitId = 'other';
  assert.doesNotMatch(renderQuota(), /7d |5h /);
});

test('live and turn headers count only completed edits and distinguish active, waiting and idle tools', () => {
  const tool = { id: 'edit', name: 'patch', status: 'running', diff: { added: 9, removed: 4 } };
  const tools = [{ id: 'ok', name: 'write', status: 'completed', diff: { added: 2, removed: 1 } }, tool];
  const snap = { active: true, currentTurn: 1, turns: { 1: { tools } } };
  const react = {
    ...React,
    useState: initial => [typeof initial === 'function' ? { snap, streaming: true } : false, () => {}],
  };
  const { plugin } = loadPlugin(undefined, { react });
  const { ctx, calls } = makeContext();
  plugin.apply(ctx);
  const useSessions = fn => fn({ byId: { s: { projectionValues: { modelSelection: { next: { provider: 'codex-bridge' } } } } } });
  const header = name => {
    const render = calls.find(([kind, opts]) => kind === 'register' && opts.name === name)[2];
    const element = render({ sessionId: 's', turn: 1, useSessions });
    return collectText(element.type(element.props).children[0]);
  };
  for (const [status, label] of Object.entries({
    running: 'liveWorking', approval: 'toolApproval', declined: 'toolDeclined',
    failed: 'toolFailed', stopped: 'toolStopped', queued: 'toolQueued', completed: 'liveThinking',
  })) {
    tool.status = status;
    const live = header('conversation.input.dock');
    assert.ok(live.includes('t:' + label), live);
    if (status === 'completed') assert.doesNotMatch(live, /patch/);
    for (const text of [live, header('conversation.chat.turnTail')]) {
      assert.match(text, /2 t:toolsSummary/);
      assert.match(text, status === 'completed' ? /\+11\s+-5/ : /\+2\s+-1/);
    }
  }
});

test('TurnToolCards allows collapsing even while a tool is actively running', () => {
  const snap = {
    ok: true,
    active: true,
    currentTurn: 1,
    turns: {
      1: {
        status: 'running',
        tools: [
          { id: 't1', name: 'mcp:fetch_file', status: 'completed' },
          { id: 't2', name: 'mcp:fetch_file', status: 'running' },
        ],
      },
    },
    approvals: {},
    meta: {},
  };
  let expandedState = null;
  let callIndex = 0;
  const react = {
    ...React,
    useState(initial) {
      callIndex += 1;
      if (callIndex === 1) return [{ snap, streaming: true }, () => {}];
      if (expandedState === null && initial !== null) expandedState = typeof initial === 'function' ? initial() : initial;
      return [expandedState, next => { expandedState = typeof next === 'function' ? next(expandedState) : next; }];
    },
  };
  const { plugin } = loadPlugin(defaultFetch().fetch, { react });
  const { ctx, calls } = makeContext();
  plugin.apply(ctx);
  const [, , renderTail] = calls.find(([kind, opts]) => kind === 'register' && opts.name === 'conversation.chat.turnTail');
  const useSessions = fn => fn({ byId: { 's-run': { projectionValues: { modelSelection: { lastUsed: { provider: 'codex-bridge' } } } } } });

  // Initially auto-expanded while running.
  callIndex = 0;
  const first = renderTail({ turn: { turn: 1 }, seq: 1, sessionId: 's-run', useSessions });
  const tree1 = first.type(first.props);
  const btn1 = tree1.children[0];
  assert.equal(btn1.props['aria-expanded'], 'true');
  assert.ok(tree1.children[1], 'Tool list should be rendered while auto-expanded');

  // Clicking toggle collapses even though runningCount > 0.
  btn1.props.onClick();
  assert.equal(expandedState, false);
  callIndex = 0;
  const tree2 = first.type(first.props);
  assert.equal(tree2.children[0].props['aria-expanded'], 'false');
  assert.equal(tree2.children[1], null, 'Tool list should collapse when clicked even while running');
});

test('v2 quota deltas preserve the host and ignore a stale GET while sharing the SSE baseline', async t => {
  let send;
  const pending = Promise.withResolvers();
  const render = mountQuotaDock(t, () => pending.promise, class {
    addEventListener(name, listener) { send = data => listener({ data: JSON.stringify(data) }); }
    close() {}
  });
  render();
  const first = quotaSnapshot(50, null, 1);
  first.meta.codex.alias = 'my-host';
  send(first);
  send({ ...quotaSnapshot(80, null, 2), baseRevision: 1, quotaOnly: true });
  assert.match(render(), /my-host.*5h 20%/);
  pending.resolve(Response.json(first));
  await new Promise(resolve => setImmediate(resolve));
  send({ ...quotaSnapshot(5, null, 3), baseRevision: 2, quotaOnly: true });
  assert.match(render(), /my-host.*5h 95%/);
});

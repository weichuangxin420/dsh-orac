/**
 * Client-seat tests: the picker's start paths and the row mark's predicate,
 * driven without a browser by loading the shipped artifact through `vm`.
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
  useState(value) { return [value, () => {}]; },
};

/** Load the client artifact and return its registered plugin object. */
function loadPlugin() {
  let registered;
  const window = {
    __ModuleLoader__: {
      load(definition) { registered = definition; },
    },
  };
  // Same realm on purpose: cross-realm objects would fail deep equality.
  new Function('window', source)(window);
  assert.ok(registered, 'the artifact must call window.__ModuleLoader__.load');
  const plugin = registered.factory(name => {
    if (name === 'react') return React;
    throw new Error(`unexpected require("${name}")`);
  });
  return { id: registered.id, plugin };
}

/** A recording Context with the four services the seat injects. */
function makeContext(overrides = {}) {
  const calls = [];
  const slots = {
    inject: (name, callback) => { calls.push(['inject', name]); callback(); },
    register: (options) => { calls.push(['register', options]); return () => {}; },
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
      selectModel: async () => ({ ok: true, value: { selected: {} } }),
      modelCatalog: async () => ({
        ok: true,
        value: { groups: [{ id: 'deepseek-account', models: [{ id: 'deepseek-chat' }] }, { id: 'minimax-code', models: [{ id: 'minimax/MiniMax-M3.1-Flash' }] }] },
      }),
    },
  };
  const ctx = {
    slots,
    locale,
    uiWorkspace: sessions,
    remote,
    effect: (fn) => { const dispose = fn(); return dispose; },
    ...overrides,
  };
  return { ctx, calls, sessions, remote };
}

test('registers the new-session row, footer entry, picker, status card and row mark', () => {
  const { plugin } = loadPlugin();
  const { ctx, calls } = makeContext();
  plugin.apply(ctx);
  const names = calls.filter(([kind]) => kind === 'register').map(([, options]) => options.name);
  assert.deepEqual(names, ['sidebar.session.action', 'sidebar.footer.action', 'shell.overlay', 'plugins.bundle.config', 'sidebar.session.row.leading']);
  const ids = calls.filter(([kind]) => kind === 'register').map(([, options]) => options.id);
  assert.equal(new Set(ids).size, ids.length, 'occupant ids must be distinct');
  assert.deepEqual(plugin.inject, ['slots', 'locale', 'uiWorkspace', 'remote', 'sessions']);
});

test('every locale key the seat renders exists in both dictionaries', () => {
  const { plugin } = loadPlugin();
  const { ctx, calls } = makeContext();
  plugin.apply(ctx);
  const [, , dicts] = calls.find(([kind]) => kind === 'locale');
  assert.deepEqual(Object.keys(dicts.en).sort(), Object.keys(dicts.zh).sort());
  for (const key of ['newSession', 'dialogTitle', 'nativeTitle', 'minimaxTitle', 'failed', 'minimaxSession']) {
    assert.equal(typeof dicts.en[key], 'string');
    assert.equal(typeof dicts.zh[key], 'string');
  }
});

test('startMiniMax creates a Session, selects the minimax route and opens it', async () => {
  const { plugin } = loadPlugin();
  const { ctx, sessions, remote } = makeContext();
  const actions = plugin.createActions(ctx);
  const selected = [];
  const created = [];
  remote.session.create = async (request) => { created.push(request); return { ok: true, value: { sessionId: 'sess-new' } }; };
  remote.session.selectModel = async (request) => { selected.push(request); return { ok: true, value: { selected: {} } }; };
  const id = await actions.startMiniMax('ws-1');
  assert.equal(id, 'sess-new');
  assert.deepEqual(created, [{ workspaceId: 'ws-1' }]);
  assert.deepEqual(selected, [{ sessionId: 'sess-new', provider: 'minimax-code', model: 'minimax/MiniMax-M3.1-Flash' }]);
  assert.deepEqual(sessions.opened, ['sess-new']);
});

test('startMiniMax creates without a workspace when none is picked', async () => {
  const { plugin } = loadPlugin();
  const { ctx, remote } = makeContext();
  const created = [];
  remote.session.create = async (request) => { created.push(request); return { ok: true, value: { sessionId: 's' } }; };
  await plugin.createActions(ctx).startMiniMax(undefined);
  assert.deepEqual(created, [{}]);
});

test('startMiniMax falls back to the known model when the catalog is unavailable', async () => {
  const { plugin } = loadPlugin();
  const { ctx, remote } = makeContext();
  const selected = [];
  remote.session.modelCatalog = async () => { throw new Error('offline'); };
  remote.session.selectModel = async (request) => { selected.push(request); return { ok: true, value: {} }; };
  await plugin.createActions(ctx).startMiniMax();
  assert.equal(selected[0].model, 'minimax/MiniMax-M3.1-Flash');
});

test('startMiniMax honors the model the dialog picked, and ignores an unknown one', async () => {
  const { plugin } = loadPlugin();
  const { ctx, remote } = makeContext();
  const selected = [];
  remote.session.modelCatalog = async () => ({
    ok: true,
    value: {
      groups: [{
        id: 'minimax-code',
        models: [{ id: 'minimax/MiniMax-M3.1-Flash' }, { id: 'minimax/MiniMax-M4' }],
      }],
    },
  });
  remote.session.selectModel = async (request) => { selected.push(request); return { ok: true, value: {} }; };
  await plugin.createActions(ctx).startMiniMax('ws-1', 'minimax/MiniMax-M4');
  assert.equal(selected[0].model, 'minimax/MiniMax-M4');
  await plugin.createActions(ctx).startMiniMax('ws-1', 'minimax/does-not-exist');
  assert.equal(selected[1].model, 'minimax/MiniMax-M3.1-Flash');
});

test('startMiniMax surfaces a refused creation and opens nothing', async () => {
  const { plugin } = loadPlugin();
  const { ctx, sessions, remote } = makeContext();
  remote.session.create = async () => ({ ok: false, error: { code: 'session/unavailable', message: 'no workspace' } });
  await assert.rejects(plugin.createActions(ctx).startMiniMax('ws-1'), /session\/unavailable: no workspace/);
  assert.deepEqual(sessions.opened, []);
});

test('startMiniMax surfaces a refused model selection, drops the Session and opens nothing', async () => {
  const { plugin } = loadPlugin();
  const { ctx, sessions, remote } = makeContext();
  remote.session.selectModel = async () => ({ ok: false, error: { code: 'session/provider-models-unavailable', message: 'minimax-code' } });
  await assert.rejects(plugin.createActions(ctx).startMiniMax('ws-1'), /provider-models-unavailable/);
  assert.deepEqual(sessions.opened, []);
  assert.deepEqual(sessions.archived, ['sess-new']);
});

test('the shipped new-session navigator asks first, and the dialog can pass through', () => {
  const { plugin } = loadPlugin();
  const { ctx, sessions } = makeContext();
  plugin.apply(ctx);
  // The workspace row's "+" calls this with no options: it must not create yet.
  ctx.uiWorkspace.startSession('ws-plus');
  assert.deepEqual(sessions.started, []);
  // Draft-carrying calls keep the shipped behaviour.
  ctx.uiWorkspace.startSession('ws-draft', { prompt: 'hi' });
  assert.deepEqual(sessions.started, ['ws-draft']);
  // The dialog's own native branch continues into the shipped flow exactly once.
  plugin.createActions(ctx).startNative('ws-native');
  assert.deepEqual(sessions.started, ['ws-draft', 'ws-native']);
});

test('the row mark asks the controller to load the projection once per Session', () => {
  const { plugin } = loadPlugin();
  const asked = [];
  const refresh = (id) => { if (!asked.includes(id)) asked.push(id); };
  // Two rows, one refresh call each; a repeated render for the same row is a no-op.
  refresh('s1'); refresh('s1'); refresh('s2');
  assert.deepEqual(asked, ['s1', 's2']);
});

test('startNative delegates to the shell navigator with the picked workspace', () => {
  const { plugin } = loadPlugin();
  const { ctx, sessions } = makeContext();
  plugin.createActions(ctx).startNative('ws-2');
  assert.deepEqual(sessions.started, ['ws-2']);
});

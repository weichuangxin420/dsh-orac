import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdir, mkdtemp, readFile, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

import { createOpenCode, parseConfigOptions } from '../host/opencode.js';

async function makeTemp(prefix) {
  const root = await mkdtemp(path.join(os.tmpdir(), prefix));
  const workspace = path.join(root, 'workspace');
  const bindings = path.join(root, 'bindings');
  await mkdir(workspace, { recursive: true });
  return { root, workspace, bindings, cleanup: () => rm(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 20 }) };
}

const MODELS = {
  'opencode-go/deepseek-v4.1-flash': { name: 'OpenCode Go / DeepSeek V4.1 Flash', efforts: ['low', 'high', 'max', 'default'] },
  'opencode-go/kimi-k3.1-pro': { name: 'OpenCode Go / Kimi K3.1 Pro', efforts: ['max', 'default'] },
};

/** A configuration shaped like OpenCode ACP's `session/new` configOptions. */
function configOf(state) {
  const model = MODELS[state.model];
  return [
    {
      id: 'model', name: 'Model', category: 'model', type: 'select',
      currentValue: state.model,
      options: Object.entries(MODELS).map(([id, info]) => ({ value: id, name: info.name })),
    },
    ...(model?.efforts?.length
      ? [{
        id: 'effort', name: 'Effort', category: 'thought_level', type: 'select',
        currentValue: model.efforts.includes(state.effort) ? state.effort : 'default',
        options: model.efforts.map(value => ({ value, name: value })),
      }]
      : []),
    {
      id: 'mode', name: 'Session Mode', category: 'mode', type: 'select',
      currentValue: state.mode,
      options: [{ value: 'build', name: 'Build' }, { value: 'plan', name: 'Plan' }],
    },
  ];
}

function fakeClientFactory(behavior = {}) {
  const calls = [];
  let seq = 0;
  const makeClient = (options) => {
    let running = false;
    const state = { model: 'opencode-go/deepseek-v4.1-flash', effort: 'default', mode: 'build' };
    const client = {
      options,
      get running() { return running; },
      async initialize() {
        calls.push(['initialize', options.arguments]);
        running = true;
        return {
          protocolVersion: 1,
          agentCapabilities: {
            loadSession: true,
            promptCapabilities: { image: true },
            sessionCapabilities: { resume: {} },
          },
        };
      },
      async newSession(params) {
        calls.push(['newSession', params.cwd]);
        return { sessionId: `ses-${++seq}`, configOptions: configOf(state) };
      },
      async resumeSession(params) {
        calls.push(['resumeSession', params.sessionId]);
        return { configOptions: configOf(state) };
      },
      async loadSession(params) {
        calls.push(['loadSession', params.sessionId]);
        return { configOptions: configOf(state) };
      },
      async setConfigOption(sessionId, configId, value) {
        calls.push(['setConfigOption', sessionId, configId, value]);
        if (configId === 'model') {
          if (!MODELS[value]) throw Object.assign(new Error('invalid model'), { code: -32602 });
          state.model = value;
          state.effort = 'default';
        } else if (configId === 'effort') {
          const efforts = MODELS[state.model]?.efforts ?? [];
          if (!efforts.includes(value)) throw new Error('invalid effort');
          state.effort = value;
        } else if (configId === 'mode') {
          state.mode = value;
        } else {
          throw new Error('invalid config option');
        }
        return { configOptions: configOf(state) };
      },
      async setMode(sessionId, modeId) {
        calls.push(['setMode', sessionId, modeId]);
        state.mode = modeId;
        return {};
      },
      async closeSession(sessionId) {
        calls.push(['closeSession', sessionId]);
        return {};
      },
      async request(method, params) {
        calls.push(['request', method, params]);
        if (method === 'session/delete') return {};
        throw new Error('unexpected ' + method);
      },
      async prompt(params) {
        calls.push(['prompt', params.sessionId, params.blocks]);
        if (behavior.prompt) return behavior.prompt(params, { options, state, client });
        params.onUpdate?.({ sessionUpdate: 'agent_thought_chunk', messageId: 'm0:reasoning:0', content: { type: 'text', text: 'thinking' } });
        params.onUpdate?.({ sessionUpdate: 'session_info_update', title: 'OpenCode test title' });
        const permission = await options.onRequest('session/request_permission', {
          sessionId: params.sessionId,
          toolCall: { toolCallId: 'call-1', title: 'Run shell command', kind: 'execute', rawInput: { command: 'echo hi' } },
          options: [
            { optionId: 'once', kind: 'allow_once', name: 'Allow once' },
            { optionId: 'reject', kind: 'reject_once', name: 'Reject' },
          ],
        });
        const allowed = permission?.outcome?.outcome === 'selected' && permission.outcome.optionId === 'once';
        params.onUpdate?.({
          sessionUpdate: 'tool_call', toolCallId: 'call-1', name: 'shell', title: 'shell', kind: 'execute',
          status: allowed ? 'in_progress' : 'failed', rawInput: { command: 'echo hi' },
        });
        if (allowed) {
          params.onUpdate?.({
            sessionUpdate: 'tool_call_update', toolCallId: 'call-1', status: 'completed',
            content: [{ type: 'content', content: { type: 'text', text: 'hi\n' } }],
          });
        }
        params.onUpdate?.({ sessionUpdate: 'agent_message_chunk', messageId: 'm1', content: { type: 'text', text: 'Done!' } });
        params.onUpdate?.({ sessionUpdate: 'usage_update', used: 320, size: 1000000 });
        return { stopReason: 'end_turn', usage: { inputTokens: 20, outputTokens: 5, totalTokens: 25, cachedReadTokens: 4 } };
      },
      stop() {
        calls.push(['stop']);
        running = false;
      },
    };
    return client;
  };
  return { makeClient, calls };
}

test('parseConfigOptions maps model, effort and mode config options', () => {
  const parsed = parseConfigOptions(configOf({ model: 'opencode-go/kimi-k3.1-pro', effort: 'max', mode: 'plan' }));
  assert.deepEqual(parsed.models.map(m => m.id), ['opencode-go/deepseek-v4.1-flash', 'opencode-go/kimi-k3.1-pro']);
  assert.equal(parsed.model, 'opencode-go/kimi-k3.1-pro');
  assert.deepEqual(parsed.efforts, ['max', 'default']);
  assert.equal(parsed.effort, 'max');
  assert.deepEqual(parsed.modes, ['build', 'plan']);
  assert.equal(parsed.mode, 'plan');
  assert.deepEqual(parseConfigOptions(undefined).models, []);
});

test('OpenCode catalog discovery reads configOptions and per-model efforts, then caches on disk', async () => {
  const tmp = await makeTemp('orac-opencode-');
  try {
    const f = fakeClientFactory();
    const route = createOpenCode({ directory: tmp.bindings, makeClient: f.makeClient, resolveCommand: () => '/fake/opencode' });
    const quick = await route.describe(new URLSearchParams(''));
    assert.equal(quick.available, true);
    assert.equal(quick.id, 'opencode');
    assert.equal(quick.provider, 'opencode-acp');
    assert.deepEqual(quick.models.map(m => m.id), ['opencode-default']);
    assert.equal(quick.cached, false);

    const full = await route.describe(new URLSearchParams('models=1'));
    assert.equal(full.error, undefined);
    assert.equal(full.cached, true);
    assert.deepEqual(full.models.map(m => m.id), ['opencode-default', 'opencode-go/deepseek-v4.1-flash', 'opencode-go/kimi-k3.1-pro']);
    const flash = full.models.find(m => m.id === 'opencode-go/deepseek-v4.1-flash');
    assert.deepEqual(flash.efforts, ['default', 'low', 'high', 'max']);
    assert.equal(flash.defaultEffort, 'default');
    const kimi = full.models.find(m => m.id === 'opencode-go/kimi-k3.1-pro');
    assert.deepEqual(kimi.efforts, ['default', 'max']);
    // The default model's variants come from the session/new response.
    assert.deepEqual(full.models[0].efforts, ['default', 'low', 'high', 'max']);
    // Probing walks the catalog and deletes its throwaway session.
    assert.ok(f.calls.some(c => c[0] === 'setConfigOption' && c[2] === 'model' && c[3] === 'opencode-go/kimi-k3.1-pro'));
    assert.ok(f.calls.some(c => c[0] === 'request' && c[1] === 'session/delete'));
    assert.ok(f.calls.some(c => c[0] === 'stop'));

    const before = f.calls.filter(c => c[0] === 'newSession').length;
    const again = await route.describe(new URLSearchParams('models=1'));
    assert.equal(again.cached, true);
    assert.equal(f.calls.filter(c => c[0] === 'newSession').length, before);

    // A new route instance restores the catalog from disk without any process.
    const f2 = fakeClientFactory();
    const route2 = createOpenCode({ directory: tmp.bindings, makeClient: f2.makeClient, resolveCommand: () => '/fake/opencode' });
    const restored = await route2.describe(new URLSearchParams(''));
    assert.equal(restored.models.length, 3);
    assert.equal(restored.cached, true);
    assert.equal(f2.calls.length, 0);
    route.dispose();
    route2.dispose();
  } finally {
    await tmp.cleanup();
  }
});

test('OpenCode model() validates the model and effort against the probed catalog', async () => {
  const tmp = await makeTemp('orac-opencode-');
  try {
    const f = fakeClientFactory();
    const route = createOpenCode({ directory: tmp.bindings, makeClient: f.makeClient, resolveCommand: () => '/fake/opencode' });
    assert.deepEqual(await route.model({ model: 'opencode-go/kimi-k3.1-pro', effort: 'max' }), { model: 'opencode-go/kimi-k3.1-pro', reasoningEffort: 'max' });
    // No effort requested: keep the model default (materialized by DSH).
    assert.deepEqual(await route.model({ model: 'opencode-go/kimi-k3.1-pro' }), { model: 'opencode-go/kimi-k3.1-pro' });
    assert.deepEqual(await route.model({ model: 'opencode-go/deepseek-v4.1-flash', effort: 'high' }), { model: 'opencode-go/deepseek-v4.1-flash', reasoningEffort: 'high' });
    assert.deepEqual(await route.model({ model: 'opencode-default' }), { model: 'opencode-default' });
    assert.deepEqual(await route.model({ model: 'opencode-default', effort: 'max' }), { model: 'opencode-default', reasoningEffort: 'max' });
    await assert.rejects(route.model({ model: 'opencode-go/kimi-k3.1-pro', effort: 'low' }), /不支持推理档位/);
    await assert.rejects(route.model({ model: 'opencode-go/not-a-model' }), /可用的 OpenCode 模型/);
    await assert.rejects(route.model({ model: '../bad' }), /可用的 OpenCode 模型/);
    route.dispose();
  } finally {
    await tmp.cleanup();
  }
});

test('OpenCode run streams thoughts, approvals, tools, usage, and switches model/effort/mode', async () => {
  const tmp = await makeTemp('orac-opencode-');
  try {
    const f = fakeClientFactory();
    const route = createOpenCode({ directory: tmp.bindings, makeClient: f.makeClient, resolveCommand: () => '/fake/opencode' });
    await route.bind({ sessionId: 's1', workspace: tmp.workspace, mode: 'plan' });
    const approvals = [];
    const events = [];
    await route.run({
      sessionId: 's1', workspace: tmp.workspace, model: 'opencode-go/kimi-k3.1-pro', reasoningEffort: 'max',
      text: 'fix it', images: [], signal: new AbortController().signal,
    }, { emit: event => events.push(event), approve: async (item) => { approvals.push(item); return true; } });

    assert.equal(f.calls.filter(c => c[0] === 'newSession').length, 1);
    assert.ok(f.calls.some(c => c[0] === 'setConfigOption' && c[2] === 'mode' && c[3] === 'plan'), 'recorded mode is applied on open');
    assert.ok(f.calls.some(c => c[0] === 'setConfigOption' && c[2] === 'model' && c[3] === 'opencode-go/kimi-k3.1-pro'));
    assert.ok(f.calls.some(c => c[0] === 'setConfigOption' && c[2] === 'effort' && c[3] === 'max'));
    assert.equal(approvals.length, 1);
    assert.equal(approvals[0].id, 'call-1');
    assert.equal(approvals[0].name, 'Run shell command');
    assert.equal(approvals[0].command, 'echo hi');
    assert.deepEqual(events.find(e => e.type === 'reasoning'), { type: 'reasoning', text: 'thinking' });
    assert.deepEqual(events.find(e => e.type === 'title'), { type: 'title', title: 'OpenCode test title' });
    assert.equal(events.find(e => e.type === 'text').text, 'Done!');
    assert.deepEqual(events.find(e => e.type === 'usage').usage, { inputTokens: 20, outputTokens: 5, totalTokens: 25, cacheReadTokens: 4 });
    const toolEvents = events.filter(e => e.type === 'tool');
    assert.deepEqual(toolEvents.map(e => `${e.name}:${e.status}`), ['shell:running', 'shell:completed']);
    assert.equal(toolEvents.at(-1).output, 'hi');
    assert.equal(toolEvents.at(-1).command, 'echo hi');

    const info = await route.sessionInfo('s1');
    assert.deepEqual({ ...info, busy: false }, { id: 'opencode', provider: 'opencode-acp', name: 'OpenCode', mode: 'plan', modes: ['build', 'plan'], busy: false });
    const record = JSON.parse(await readFile(path.join(tmp.bindings, createHash('sha256').update('s1').digest('hex') + '.json'), 'utf8'));
    assert.equal(record.id, 'ses-1');
    assert.equal(record.mode, 'plan');

    // Second turn reuses the live client, switches model back and picks a new effort.
    events.length = 0;
    approvals.length = 0;
    await route.run({
      sessionId: 's1', workspace: tmp.workspace, model: 'opencode-go/deepseek-v4.1-flash', reasoningEffort: 'high',
      text: 'next', images: [], signal: new AbortController().signal,
    }, { emit: event => events.push(event), approve: async (item) => { approvals.push(item); return true; } });
    assert.equal(f.calls.filter(c => c[0] === 'newSession').length, 1, 'no second process for a live session');
    assert.ok(f.calls.some(c => c[0] === 'setConfigOption' && c[2] === 'model' && c[3] === 'opencode-go/deepseek-v4.1-flash'));
    assert.ok(f.calls.some(c => c[0] === 'setConfigOption' && c[2] === 'effort' && c[3] === 'high'));

    // Mode switch persists to the binding and reaches the live ACP client.
    await route.setMode('s1', 'build');
    assert.ok(f.calls.some(c => c[0] === 'setMode' && c[1] === 'ses-1' && c[2] === 'build'));
    assert.equal((await route.sessionInfo('s1')).mode, 'build');
    const updated = JSON.parse(await readFile(path.join(tmp.bindings, createHash('sha256').update('s1').digest('hex') + '.json'), 'utf8'));
    assert.equal(updated.mode, 'build');
    route.dispose();
  } finally {
    await tmp.cleanup();
  }
});

test('OpenCode denies tools the user rejects and resumes a stored session after idle release', async () => {
  const tmp = await makeTemp('orac-opencode-');
  try {
    const f = fakeClientFactory();
    const route = createOpenCode({ directory: tmp.bindings, makeClient: f.makeClient, resolveCommand: () => '/fake/opencode', idleMs: 20 });
    await route.bind({ sessionId: 's2', workspace: tmp.workspace });
    const events = [];
    await route.run({
      sessionId: 's2', workspace: tmp.workspace, model: 'opencode-default', text: 'try', images: [], signal: new AbortController().signal,
    }, { emit: event => events.push(event), approve: async () => false });
    assert.equal(events.find(e => e.type === 'text').text, 'Done!');
    // Denied permission maps to reject_once, so the tool is recorded as failed.
    assert.equal(events.find(e => e.type === 'tool').status, 'failed');
    // An empty bind has no mode: the session/new default mode is used.
    assert.equal((await route.sessionInfo('s2')).mode, 'build');

    // Busy guard: a second turn while one is running is refused.
    let release;
    const gate = new Promise(resolve => { release = resolve; });
    const f2 = fakeClientFactory({
      prompt: async (params) => {
        await gate;
        params.onUpdate?.({ sessionUpdate: 'agent_message_chunk', messageId: 'm', content: { type: 'text', text: 'slow' } });
        return { stopReason: 'end_turn' };
      },
    });
    const route2 = createOpenCode({ directory: tmp.bindings, makeClient: f2.makeClient, resolveCommand: () => '/fake/opencode', idleMs: 20 });
    await route2.bind({ sessionId: 's3', workspace: tmp.workspace });
    const pending = route2.run({
      sessionId: 's3', workspace: tmp.workspace, model: 'opencode-default', text: 'slow', images: [], signal: new AbortController().signal,
    }, { emit: () => {}, approve: async () => true });
    await assert.rejects(route2.run({
      sessionId: 's3', workspace: tmp.workspace, model: 'opencode-default', text: 'again', images: [], signal: new AbortController().signal,
    }, { emit: () => {}, approve: async () => true }), /正在运行/);
    release();
    await pending;
    route2.dispose();

    // Release the idle session, then open it again: it must resume the stored session id.
    await new Promise(resolve => setTimeout(resolve, 80));
    const resumed = fakeClientFactory();
    const route3 = createOpenCode({ directory: tmp.bindings, makeClient: resumed.makeClient, resolveCommand: () => '/fake/opencode' });
    const recordBefore = await readFile(path.join(tmp.bindings, createHash('sha256').update('s2').digest('hex') + '.json'), 'utf8');
    await route3.run({
      sessionId: 's2', workspace: tmp.workspace, model: 'opencode-go/kimi-k3.1-pro', reasoningEffort: 'max', text: 'again', images: [], signal: new AbortController().signal,
    }, { emit: () => {}, approve: async () => true });
    const stored = JSON.parse(recordBefore);
    assert.ok(resumed.calls.some(c => c[0] === 'resumeSession' && c[1] === stored.id), 'reuses the stored OpenCode session');
    assert.equal(resumed.calls.filter(c => c[0] === 'newSession').length, 0);
    route.dispose();
    route3.dispose();
  } finally {
    await tmp.cleanup();
  }
});

test('OpenCode binding, missing executable and prune errors stay explicit', async () => {
  const tmp = await makeTemp('orac-opencode-');
  try {
    const route = createOpenCode({ directory: tmp.bindings, makeClient: fakeClientFactory().makeClient, resolveCommand: () => undefined });
    const desc = await route.describe(new URLSearchParams(''));
    assert.equal(desc.available, false);
    assert.equal(route.status().available, false);
    await assert.rejects(route.bind({ sessionId: 's1', workspace: tmp.workspace }), /未找到 OpenCode 可执行文件/);
    assert.deepEqual(await route.listModels(), []);
    route.dispose();

    const f = fakeClientFactory();
    const ok = createOpenCode({ directory: tmp.bindings, makeClient: f.makeClient, resolveCommand: () => '/fake/opencode' });
    await ok.bind({ sessionId: 'keep', workspace: tmp.workspace });
    await ok.bind({ sessionId: 'drop', workspace: tmp.workspace });
    await assert.rejects(ok.bind({ sessionId: 'keep', workspace: tmp.workspace }), /EEXIST/);
    assert.equal(await ok.pruneBindings(['keep']), 1);
    assert.equal(await ok.sessionInfo('keep') !== null, true);
    assert.equal(await ok.sessionInfo('drop'), null);
    ok.dispose();
  } finally {
    await tmp.cleanup();
  }
});

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { chmod, mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

import { AcpError } from '../host/acp.js';
import { CLI_TIMEOUTS, createAntigravity, findAntigravity, groupModels, registerAntigravity } from '../host/antigravity.js';
import { antigravityLimits } from '../host/quota.js';
import { ANTIGRAVITY } from '../host/route.js';

const user = text => ({ role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text }] });

function usageResponse(groups) {
  return { status: 'SUCCESS', command: { name: 'usage', data: { groups } }, response: 'unused output' };
}

test('agy one-shot commands get more than the 15s startup time: usage 45s and models 30s', () => {
  assert.equal(CLI_TIMEOUTS.default, 15_000);
  assert.ok(CLI_TIMEOUTS.quota >= 45_000);
  assert.ok(CLI_TIMEOUTS.catalog >= 30_000);
});

test('agy usage converts remaining fractions, preserves zero and filters invalid or expired buckets', () => {
  const now = Date.parse('2026-12-13T12:00:00Z');
  const response = usageResponse([
    { name: 'Gemini Models', description: 'unused', buckets: [
      { window: 'weekly', remaining_fraction: 0.384, reset_time: '2026-12-18T08:54:06Z' },
      { window: '5h', remaining_fraction: 0.928, reset_time: '2026-12-13T17:22:07Z' },
    ] },
    { name: 'Claude and GPT models', buckets: [
      { window: 'weekly', remaining_fraction: 1 },
      { window: '5h', remaining_fraction: 0 },
    ] },
    { name: 'invalid', buckets: [
      { window: 'weekly', remaining_fraction: 0.6, reset_time: '2026-12-13T12:00:00Z' },
      { window: '5h', remaining_fraction: 0.4, reset_time: 'bad date' },
      { window: '5h', remaining_fraction: -0.1 }, { window: 'weekly', remaining_fraction: 2 },
      { window: 'daily', remaining_fraction: 0.7 }, { window: '5h', remaining_fraction: null }, null,
    ] }, null,
  ]);
  assert.deepEqual(antigravityLimits(response, now), [
    { name: 'Gemini Models',
      primary: { remainingPercent: 93, resetsAt: Date.parse('2026-12-13T17:22:07Z') },
      secondary: { remainingPercent: 38, resetsAt: Date.parse('2026-12-18T08:54:06Z') } },
    { name: 'Claude and GPT models',
      primary: { remainingPercent: 0, resetsAt: null }, secondary: { remainingPercent: 100, resetsAt: null } },
  ]);
  assert.deepEqual(antigravityLimits({ ...response, status: 'ERROR' }, now), []);
  assert.deepEqual(antigravityLimits(null), []);
});

test('Antigravity quota reads require a binding, coalesce per account and never start ACP or persist account data', async t => {
  const tmp = await makeTemp('orac-agy-quota-');
  const gate = Promise.withResolvers();
  let reads = 0;
  let pushes = 0;
  const route = createAntigravity({
    directory: tmp.bindings, command: '/fake/agy', onQuotaChange: () => pushes++,
    makeClient: () => assert.fail('usage must not open a conversation'),
    usage: async (bin, signal) => {
      reads++;
      assert.equal(bin, '/fake/agy');
      assert.equal(signal, route.signal);
      if (reads === 1) await gate.promise;
      if (reads === 3) throw new Error('not logged in, private diagnostics');
      if (reads === 4) throw new Error('unknown subcommand usage');
      if (reads === 5) throw Object.assign(new Error('command failed'), {
        stderr: 'W1213 20:50:32.000000 auth: not logged in\nrequest timeout',
      });
      if (reads === 6) throw Object.assign(new Error('not logged in'), { killed: true, signal: 'SIGTERM' });
      if (reads === 7) return { status: 'ERROR', response: 'Please run agy login' };
      return usageResponse([{ name: 'Gemini Models', buckets: [{ window: '5h', remaining_fraction: 0.1 * reads }] }]);
    },
  });
  t.after(async () => { route.dispose(); await tmp.cleanup(); });
  await assert.rejects(route.refreshQuota('native'), /绑定/);
  for (const sessionId of ['a', 'b']) await route.bind({ sessionId, workspace: tmp.workspace });
  assert.equal((await route.sessionInfo('a')).quota, undefined);
  assert.equal(reads, 0);
  const pending = Promise.all([route.refreshQuota('a'), route.refreshQuota('b')]);
  await new Promise(resolve => setTimeout(resolve, 35));
  gate.resolve();
  assert.deepEqual(await pending, [true, true]);
  assert.equal(pushes, 1);
  assert.equal(await route.refreshQuota('b', false), true);
  assert.equal(reads, 1);
  assert.equal((await route.sessionInfo('b')).quota.groups[0].primary.remainingPercent, 10);
  assert.equal(await route.refreshQuota('a'), true);
  assert.equal((await route.sessionInfo('b')).quota.groups[0].primary.remainingPercent, 20);
  assert.equal(await route.refreshQuota('b'), false);
  const failed = (await route.sessionInfo('a')).quota;
  assert.equal(failed.error, 'login');
  assert.deepEqual(failed.groups, []);
  assert.doesNotMatch(JSON.stringify(failed), /private/);
  assert.equal(await route.refreshQuota('a', false), false);
  assert.equal(reads, 3);
  assert.equal(await route.refreshQuota('a'), false);
  assert.equal((await route.sessionInfo('a')).quota.error, 'unsupported');
  for (const reason of ['timeout', 'timeout', 'login']) {
    assert.equal(await route.refreshQuota('a'), false);
    assert.equal((await route.sessionInfo('a')).quota.error, reason);
  }
  assert.equal(await route.refreshQuota('b'), true);
  assert.equal((await route.sessionInfo('a')).quota.error, undefined);
  const reopened = createAntigravity({ directory: tmp.bindings, command: '/fake/agy' });
  assert.equal((await reopened.sessionInfo('a')).quota, undefined);
  reopened.dispose();
});

async function makeTemp(prefix) {
  const root = await mkdtemp(path.join(os.tmpdir(), prefix));
  const workspace = path.join(root, 'workspace');
  const bindings = path.join(root, 'bindings');
  await mkdir(workspace, { recursive: true });
  return { root, workspace, bindings, cleanup: () => rm(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 20 }) };
}

function fakeClientFactory(behavior = {}) {
  const calls = [];
  const clients = [];
  let seq = 0;

  const makeClient = (options) => {
    let running = false;
    let onRequest = options.onRequest;
    const client = {
      options,
      get running() { return running; },
      stopped: false,
      triggerRequest: (method, params) => onRequest(method, params),
      async initialize() {
        calls.push(['initialize']);
        running = true;
        if (behavior.initialize) return behavior.initialize(client);
        return {
          protocolVersion: 1,
          agentCapabilities: {
            loadSession: true,
            promptCapabilities: { image: behavior.images ?? true },
            sessionCapabilities: { resume: behavior.resumeCap === false ? undefined : {} },
          },
        };
      },
      async newSession(params) {
        calls.push(['newSession', params]);
        if (behavior.newSession) return behavior.newSession(params, client);
        return {
          sessionId: `agy-sess-${++seq}`,
          models: {
            currentModelId: behavior.defaultModel ?? 'gemini-4-neon-high',
            availableModels: behavior.availableModels ?? [
              { modelId: 'gemini-4-neon-high', name: 'Gemini 4 Neon (High)' },
              { modelId: 'gemini-4-neon-low', name: 'Gemini 4 Neon (Low)' },
            ],
          },
          modes: { currentModeId: behavior.initialMode ?? 'default' },
        };
      },
      async resumeSession(params) {
        calls.push(['resumeSession', params]);
        if (behavior.resumeSession) return behavior.resumeSession(params, client);
        return {
          sessionId: params.sessionId,
          models: {
            currentModelId: behavior.resumeCurrentModel ?? behavior.defaultModel ?? 'gemini-4-neon-high',
            availableModels: behavior.resumeAvailableModels ?? behavior.availableModels ?? [
              { modelId: 'gemini-4-neon-high', name: 'Gemini 4 Neon (High)' },
              { modelId: 'gemini-4-neon-low', name: 'Gemini 4 Neon (Low)' },
            ],
          },
          modes: { currentModeId: 'default' },
        };
      },
      async loadSession(params, onUpdate) {
        calls.push(['loadSession', params]);
        if (behavior.loadSession) return behavior.loadSession(params, onUpdate, client);
        onUpdate?.({ sessionUpdate: 'agent_message_chunk', content: { text: 'replayed history' } });
        return {
          sessionId: params.sessionId,
          models: {
            currentModelId: behavior.defaultModel ?? 'gemini-4-neon-high',
            availableModels: behavior.availableModels ?? [
              { modelId: 'gemini-4-neon-high', name: 'Gemini 4 Neon (High)' },
            ],
          },
        };
      },
      async setMode(sessionId, modeId) {
        calls.push(['setMode', sessionId, modeId]);
        return {};
      },
      async setModel(sessionId, modelId) {
        calls.push(['setModel', sessionId, modelId]);
        if (behavior.setModel) return behavior.setModel(sessionId, modelId);
        return {};
      },
      async prompt(params) {
        calls.push(['prompt', params.sessionId, params.blocks]);
        if (behavior.prompt) return behavior.prompt(params, client);
        params.onUpdate?.({ sessionUpdate: 'agent_message_chunk', messageId: 'm1', content: { text: 'ok' } });
        return { stopReason: 'end_turn', usage: { inputTokens: 12, outputTokens: 4 } };
      },
      stop() {
        calls.push(['stop']);
        running = false;
        client.stopped = true;
      },
    };
    clients.push(client);
    return client;
  };

  return { makeClient, calls, clients };
}

test('findAntigravity resolves an executable file and rejects missing or non-executable targets', async () => {
  const tmp = await makeTemp('orac-agy-find-');
  try {
    const bin = path.join(tmp.root, 'agy');
    await writeFile(bin, '#!/bin/sh\nexit 0\n');
    await chmod(bin, 0o644);
    if (process.platform !== 'win32') assert.equal(findAntigravity(bin), undefined, 'non-executable file is ignored');
    await chmod(bin, 0o755);
    assert.equal(findAntigravity(bin), bin);
    assert.equal(findAntigravity(tmp.root), undefined, 'directories are ignored');
    assert.equal(findAntigravity(path.join(tmp.root, 'missing-agy')), undefined);
  } finally {
    await tmp.cleanup();
  }
});

test('describe caches CLI model discovery, supports force refresh, and classifies login vs catalog errors', async () => {
  const tmp = await makeTemp('orac-agy-desc-');
  try {
    let calls = 0;
    let nextResult = async () => {
      calls += 1;
      return [{ id: 'gemini-4-neon-high', name: 'Gemini 4 Neon (High)', provider: ANTIGRAVITY, inputModalities: ['text', 'image'] }];
    };
    const route = createAntigravity({ directory: tmp.bindings, command: '/fake/agy', list: () => nextResult() });

    // Without ?models=1, CLI is never invoked.
    const initial = await route.describe(new URLSearchParams());
    assert.equal(initial.available, true);
    assert.equal(initial.cached, false);
    assert.equal(initial.models.length, 1);
    assert.equal(calls, 0);

    // First ?models=1 fetches and caches.
    const discovered = await route.describe(new URLSearchParams('models=1'));
    assert.equal(discovered.error, undefined);
    assert.equal(discovered.cached, true);
    assert.equal(discovered.models.length, 2);
    assert.equal(calls, 1);
    assert.deepEqual(route.status(), { available: true, models: 1 });

    // Repeat ?models=1 uses cache without spawning CLI again.
    await route.describe(new URLSearchParams('models=1'));
    assert.equal(calls, 1);

    // ?models=1&refresh=1 forces re-query; login errors map cleanly to 'login'.
    nextResult = async () => {
      calls += 1;
      const err = new Error('Command failed: agy models');
      err.stderr = 'Error: Please sign in to view available models. Launch the CLI without arguments to sign in.';
      throw err;
    };
    const loginErr = await route.describe(new URLSearchParams('models=1&refresh=1'));
    assert.equal(loginErr.error, 'login');
    assert.equal(calls, 2);

    // Generic errors map to 'models'.
    nextResult = async () => {
      calls += 1;
      throw new Error('network timeout');
    };
    const catErr = await route.describe(new URLSearchParams('models=1&refresh=1'));
    assert.equal(catErr.error, 'models');
    assert.equal(calls, 3);

    // Missing CLI reports available: false without calling list.
    const missingRoute = createAntigravity({ directory: tmp.bindings, command: undefined, list: () => assert.fail('must not call') });
    assert.deepEqual(missingRoute.status(), { available: false, models: 0 });
    const absent = await missingRoute.describe(new URLSearchParams('models=1'));
    assert.equal(absent.available, false);
    route.dispose();
    missingRoute.dispose();
  } finally {
    await tmp.cleanup();
  }
});

test('streams thoughts, tool progress, text and usage, and reuses the live child across turns', async () => {
  const tmp = await makeTemp('orac-agy-stream-');
  try {
    const { makeClient, calls } = fakeClientFactory({
      initialMode: 'plan',
      prompt: async ({ onUpdate }) => {
        onUpdate({ sessionUpdate: 'agent_thought_chunk', content: { text: 'plan step' } });
        onUpdate({ sessionUpdate: 'tool_call', toolCallId: 't1', title: 'Read file', status: 'in_progress' });
        onUpdate({ sessionUpdate: 'tool_call_update', toolCallId: 't1', status: 'in_progress' }); // duplicate status suppressed
        onUpdate({ sessionUpdate: 'tool_call_update', toolCallId: 't1', status: 'completed' });
        onUpdate({ sessionUpdate: 'agent_message_chunk', messageId: 'm1', content: { text: 'Hello ' } });
        onUpdate({ sessionUpdate: 'agent_message_chunk', messageId: 'm1', content: { text: 'Antigravity' } });
        return { stopReason: 'end_turn', usage: { inputTokens: 100, outputTokens: 25, cachedReadTokens: 10 } };
      },
    });
    const route = createAntigravity({ directory: tmp.bindings, command: '/fake/agy', makeClient });
    await route.bind({ sessionId: 's1', workspace: tmp.workspace });

    const events = [];
    const controller = new AbortController();
    await route.run(
      { sessionId: 's1', workspace: tmp.workspace, model: 'gemini-4-neon-low', text: 'hi', images: [], signal: controller.signal },
      { emit: e => events.push(e), approve: async () => false },
    );

    assert.ok(calls.some(c => c[0] === 'newSession'));
    assert.ok(calls.some(c => c[0] === 'setMode' && c[2] === 'default'));
    assert.ok(calls.some(c => c[0] === 'setModel' && c[2] === 'gemini-4-neon-low'));
    assert.deepEqual(events.filter(e => e.type === 'reasoning'), [{ type: 'reasoning', text: 'plan step' }]);
    assert.deepEqual(events.filter(e => e.type === 'tool'), [
      { type: 'tool', id: 't1', name: 'Read file', status: 'running' },
      { type: 'tool', id: 't1', name: 'Read file', status: 'completed' },
    ]);
    assert.equal(events.filter(e => e.type === 'text').map(e => e.text).join(''), 'Hello Antigravity');
    assert.deepEqual(events.find(e => e.type === 'usage').usage, { inputTokens: 100, outputTokens: 25, cacheReadTokens: 10 });

    // Second turn reuses live child without resumeSession or newSession.
    calls.length = 0;
    await route.run(
      { sessionId: 's1', workspace: tmp.workspace, model: 'agy-default', text: 'next', images: [], signal: controller.signal },
      { emit: () => {}, approve: async () => false },
    );
    assert.equal(calls.some(c => c[0] === 'newSession'), false);
    assert.equal(calls.some(c => c[0] === 'resumeSession'), false);
    assert.ok(calls.some(c => c[0] === 'setModel' && c[2] === 'gemini-4-neon-high'));
    route.dispose();
  } finally {
    await tmp.cleanup();
  }
});

test('cross-process restart resumes the persisted session and never silently creates a new session on failure', async () => {
  const tmp = await makeTemp('orac-agy-resume-');
  try {
    // Process 1: create session.
    const p1 = fakeClientFactory();
    const r1 = createAntigravity({ directory: tmp.bindings, command: '/fake/agy', makeClient: p1.makeClient });
    await r1.bind({ sessionId: 's1', workspace: tmp.workspace });
    await r1.run(
      { sessionId: 's1', workspace: tmp.workspace, model: 'agy-default', text: 'first', images: [], signal: new AbortController().signal },
      { emit: () => {}, approve: async () => false },
    );
    r1.dispose();

    // Process 2: resumes same sessionId without calling newSession.
    const p2 = fakeClientFactory();
    const r2 = createAntigravity({ directory: tmp.bindings, command: '/fake/agy', makeClient: p2.makeClient });
    await r2.run(
      { sessionId: 's1', workspace: tmp.workspace, model: 'agy-default', text: 'second', images: [], signal: new AbortController().signal },
      { emit: () => {}, approve: async () => false },
    );
    assert.equal(p2.calls.some(c => c[0] === 'newSession'), false);
    assert.ok(p2.calls.some(c => c[0] === 'resumeSession' && c[1].sessionId === 'agy-sess-1'));
    r2.dispose();

    // Process 3: resumeSession returns -32002 -> MUST fail, MUST NOT call newSession.
    const p3 = fakeClientFactory({
      resumeSession: async () => { throw new AcpError('session not found', -32002); },
    });
    const r3 = createAntigravity({ directory: tmp.bindings, command: '/fake/agy', makeClient: p3.makeClient });
    await assert.rejects(
      r3.run(
        { sessionId: 's1', workspace: tmp.workspace, model: 'agy-default', text: 'third', images: [], signal: new AbortController().signal },
        { emit: () => {}, approve: async () => false },
      ),
      /无法恢复原会话/,
    );
    assert.equal(p3.calls.some(c => c[0] === 'newSession'), false);
    r3.dispose();

    // Process 4: resumeSession returns -32603 -> MUST fail, MUST NOT call newSession.
    const p4 = fakeClientFactory({
      resumeSession: async () => { throw new AcpError('Failed to read session archive', -32603); },
    });
    const r4 = createAntigravity({ directory: tmp.bindings, command: '/fake/agy', makeClient: p4.makeClient });
    await assert.rejects(
      r4.run(
        { sessionId: 's1', workspace: tmp.workspace, model: 'agy-default', text: 'fourth', images: [], signal: new AbortController().signal },
        { emit: () => {}, approve: async () => false },
      ),
      /读取原会话失败/,
    );
    assert.equal(p4.calls.some(c => c[0] === 'newSession'), false);
    r4.dispose();

    // Process 5: resumeSession directs to session/load -> falls back to loadSession and discards replay.
    const emitted = [];
    const p5 = fakeClientFactory({
      resumeSession: async () => { throw new AcpError('Please use session/load for this conversation', -32601); },
    });
    const r5 = createAntigravity({ directory: tmp.bindings, command: '/fake/agy', makeClient: p5.makeClient });
    await r5.run(
      { sessionId: 's1', workspace: tmp.workspace, model: 'agy-default', text: 'fifth', images: [], signal: new AbortController().signal },
      { emit: e => emitted.push(e), approve: async () => false },
    );
    assert.ok(p5.calls.some(c => c[0] === 'loadSession' && c[1].sessionId === 'agy-sess-1'));
    assert.equal(p5.calls.some(c => c[0] === 'newSession'), false);
    assert.equal(emitted.some(e => e.text === 'replayed history'), false);
    r5.dispose();
  } finally {
    await tmp.cleanup();
  }
});

test('permission requests only allow once, deny on error/rejection, and cancel on mismatch or abort', async () => {
  const tmp = await makeTemp('orac-agy-perm-');
  try {
    const approvedInputs = [];
    const responses = [];
    const { makeClient } = fakeClientFactory({
      prompt: async (params, client) => {
        const options = [
          { optionId: 'always', kind: 'allow_always' },
          { optionId: 'once', kind: 'allow_once' },
          { optionId: 'deny', kind: 'reject_once' },
        ];
        responses.push(await client.triggerRequest('session/request_permission', {
          sessionId: params.sessionId,
          options,
          toolCall: {
            toolCallId: 'c1',
            title: 'Write file',
            rawInput: { command: 'apply patch' },
            content: [{ type: 'diff', path: '/workspace/a.js', newText: 'console.log(1);' }],
          },
        }));
        responses.push(await client.triggerRequest('session/request_permission', {
          sessionId: 'wrong-session',
          options,
          toolCall: { toolCallId: 'c2', title: 'Other' },
        }));
        responses.push(await client.triggerRequest('session/request_permission', {
          sessionId: params.sessionId,
          options,
          toolCall: { toolCallId: 'c3', title: 'Denied op' },
        }));
        params.onUpdate?.({ sessionUpdate: 'agent_message_chunk', content: { text: 'done' } });
        return { stopReason: 'end_turn' };
      },
    });

    const route = createAntigravity({ directory: tmp.bindings, command: '/fake/agy', makeClient });
    await route.bind({ sessionId: 's1', workspace: tmp.workspace });
    await route.run(
      { sessionId: 's1', workspace: tmp.workspace, model: 'agy-default', text: 'edit', images: [], signal: new AbortController().signal },
      {
        emit: () => {},
        approve: async (item) => {
          approvedInputs.push(item);
          if (item.id === 'c1') return true;
          throw new Error('approval ui closed');
        },
      },
    );

    assert.equal(approvedInputs.length, 2);
    assert.equal(approvedInputs[0].path, '/workspace/a.js');
    assert.equal(approvedInputs[0].change.after, 'console.log(1);');
    assert.equal(approvedInputs[0].command, 'apply patch');
    assert.deepEqual(responses, [
      { outcome: { outcome: 'selected', optionId: 'once' } },
      { outcome: { outcome: 'cancelled' } },
      { outcome: { outcome: 'selected', optionId: 'deny' } },
    ]);
    route.dispose();
  } finally {
    await tmp.cleanup();
  }
});

test('enforces image capability, idle timeout release, auth errors, and deprecated default model fallback', async () => {
  const tmp = await makeTemp('orac-agy-edge-');
  try {
    // 1. Image capability rejection.
    const noImg = fakeClientFactory({ images: false });
    const r1 = createAntigravity({ directory: tmp.bindings, command: '/fake/agy', makeClient: noImg.makeClient });
    await r1.bind({ sessionId: 'img-s', workspace: tmp.workspace });
    await assert.rejects(
      r1.run(
        {
          sessionId: 'img-s', workspace: tmp.workspace, model: 'agy-default', text: 'look',
          images: [{ type: 'image', mimeType: 'image/png', data: 'QUJD' }], signal: new AbortController().signal,
        },
        { emit: () => {}, approve: async () => false },
      ),
      /不支持图片/,
    );
    r1.dispose();

    // 2. Idle timeout stops the child, next turn resumes it cleanly even if old defaultModel was retired.
    const idleFactory = fakeClientFactory({
      defaultModel: 'gemini-old-default',
      availableModels: [{ modelId: 'gemini-old-default', name: 'Old' }],
      resumeCurrentModel: 'gemini-new-default',
      resumeAvailableModels: [{ modelId: 'gemini-new-default', name: 'New' }],
    });
    const r2 = createAntigravity({ directory: tmp.bindings, command: '/fake/agy', makeClient: idleFactory.makeClient, idleMs: 25 });
    await r2.bind({ sessionId: 'idle-s', workspace: tmp.workspace });
    await r2.run(
      { sessionId: 'idle-s', workspace: tmp.workspace, model: 'agy-default', text: 'one', images: [], signal: new AbortController().signal },
      { emit: () => {}, approve: async () => false },
    );
    await new Promise(resolve => setTimeout(resolve, 60));
    assert.equal(idleFactory.clients[0].stopped, true, 'idle child is released after idleMs');

    // Second run resumes and gracefully uses gemini-new-default instead of failing on retired gemini-old-default.
    await r2.run(
      { sessionId: 'idle-s', workspace: tmp.workspace, model: 'agy-default', text: 'two', images: [], signal: new AbortController().signal },
      { emit: () => {}, approve: async () => false },
    );
    assert.ok(idleFactory.calls.some(c => c[0] === 'resumeSession'));
    assert.equal(idleFactory.calls.some(c => c[0] === 'setModel'), false);
    r2.dispose();

    // 3. -32000 auth error maps to login instructions.
    const authFactory = fakeClientFactory({
      newSession: async () => { throw new AcpError('Authentication required', -32000); },
    });
    const r3 = createAntigravity({ directory: tmp.bindings, command: '/fake/agy', makeClient: authFactory.makeClient });
    await r3.bind({ sessionId: 'auth-s', workspace: tmp.workspace });
    await assert.rejects(
      r3.run(
        { sessionId: 'auth-s', workspace: tmp.workspace, model: 'agy-default', text: 'hi', images: [], signal: new AbortController().signal },
        { emit: () => {}, approve: async () => false },
      ),
      /agy login/,
    );
    r3.dispose();
  } finally {
    await tmp.cleanup();
  }
});

test('registerAntigravity binds strictly to new workspace sessions and delegates auxiliary requests', async () => {
  const tmp = await makeTemp('orac-agy-reg-');
  try {
    const bin = path.join(tmp.root, 'agy');
    await writeFile(bin, '#!/bin/sh\nexit 0\n');
    await chmod(bin, 0o755);

    const effects = [];
    const selections = [];
    const events = [];
    const delegated = [];
    const agent = {
      session: { header: { cwd: tmp.workspace }, snapshotEvents: () => events },
      model: { select: choice => selections.push(choice) },
    };
    const ctx = {
      profileContext: { dir: tmp.root },
      agents: { get: id => (id === 's1' ? agent : undefined) },
      workspaceRegistry: { get: id => (id === 'w1' ? { path: tmp.workspace, sessionIds: ['s1'] } : undefined) },
      agentDefaultModel: { currentSelection: () => ({ provider: 'deepseek-account', model: 'deepseek-chat' }) },
      llm: {
        registerAdapter: (_names, adapter) => { ctx.adapter = adapter; },
        resolveCallConfig: async () => {},
        stream: async function* (input) { delegated.push(input); yield { type: 'finish', reason: { kind: 'stop' } }; },
      },
      connection: { fetch: { register: route => { ctx.route = route; return () => {}; } } },
      effect: fn => effects.push(fn()),
    };

    const route = registerAntigravity(ctx, { antigravityCommand: bin });
    assert.deepEqual(route.status(), { available: true, models: 0 });

    const getRes = await ctx.route.fetch(new Request('http://localhost/api/dsh-orac/antigravity'));
    const getBody = await getRes.json();
    assert.equal(getBody.ok, true);
    assert.equal(getBody.available, true);

    const badWs = await ctx.route.fetch(new Request('http://localhost/api/dsh-orac/antigravity', {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ sessionId: 's1', workspaceId: 'wrong', model: 'agy-default' }),
    }));
    assert.equal(badWs.status, 400);

    const okPost = await ctx.route.fetch(new Request('http://localhost/api/dsh-orac/antigravity', {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ sessionId: 's1', workspaceId: 'w1', model: 'agy-default' }),
    }));
    assert.equal(okPost.status, 200);
    assert.deepEqual(selections, [{ provider: ANTIGRAVITY, model: 'agy-default' }]);

    // Auxiliary purpose delegates to DSH default model without opening ACP.
    const auxChunks = await Array.fromAsync(ctx.adapter.stream({
      sessionId: 's1', purpose: 'session-title', reasoningEffort: 'high', messages: [user('hello')],
    }));
    assert.equal(auxChunks.at(-1).reason.kind, 'stop');
    assert.equal(delegated[0].provider, 'deepseek-account');
    assert.equal(delegated[0].reasoningEffort, undefined);

    // Recursive auxiliary fallback fails cleanly.
    ctx.agentDefaultModel.currentSelection = () => ({ provider: ANTIGRAVITY, model: 'agy-default' });
    const rec = await Array.fromAsync(ctx.adapter.stream({
      sessionId: 's1', purpose: 'compaction', messages: [user('hello')],
    }));
    assert.equal(rec.at(-1).reason.kind, 'error');

    effects.forEach(fn => fn());
  } finally {
    await tmp.cleanup();
  }
});

test('handles abort during open/prompt, rejects concurrent turns, and guards workspace path changes', async () => {
  const tmp = await makeTemp('orac-agy-cancel-');
  try {
    const otherWs = path.join(tmp.root, 'other');
    await mkdir(otherWs, { recursive: true });

    let releasePrompt;
    let promptStarted;
    const startedPromise = new Promise(resolve => { promptStarted = resolve; });
    const factory = fakeClientFactory({
      prompt: ({ signal }) => new Promise((resolve, reject) => {
        promptStarted();
        releasePrompt = () => resolve({ stopReason: 'end_turn' });
        signal.addEventListener('abort', () => reject(signal.reason), { once: true });
      }),
    });

    const route = createAntigravity({ directory: tmp.bindings, command: '/fake/agy', makeClient: factory.makeClient });
    await route.bind({ sessionId: 's1', workspace: tmp.workspace });

    const c1 = new AbortController();
    const firstTurn = route.run(
      { sessionId: 's1', workspace: tmp.workspace, model: 'agy-default', text: 'long', images: [], signal: c1.signal },
      { emit: () => {}, approve: async () => false },
    );
    await startedPromise;

    // Concurrent turn on same session is rejected.
    await assert.rejects(
      route.run(
        { sessionId: 's1', workspace: tmp.workspace, model: 'agy-default', text: 'overlap', images: [], signal: new AbortController().signal },
        { emit: () => {}, approve: async () => false },
      ),
      /正在运行/,
    );

    // Abort cancels the active turn and releases the child.
    c1.abort(new Error('user stopped'));
    await assert.rejects(firstTurn, /user stopped/);
    assert.equal(factory.clients[0].stopped, true);

    // Different workspace path is rejected without spawning a new session.
    await assert.rejects(
      route.run(
        { sessionId: 's1', workspace: otherWs, model: 'agy-default', text: 'wrong ws', images: [], signal: new AbortController().signal },
        { emit: () => {}, approve: async () => false },
      ),
      /工作区不匹配/,
    );

    // Keep linter happy with releasePrompt reference if needed.
    assert.equal(typeof releasePrompt, 'function');
    route.dispose();
  } finally {
    await tmp.cleanup();
  }
});

test('groupModels collapses effort variants, persists catalog to disk, and forwards reasoningEffort', async () => {
  const tmp = await makeTemp('orac-agy-group-');
  try {
    const grouped = groupModels([
      { id: 'gemini-4-neon-high', name: 'Gemini 4 Neon (High)' },
      { id: 'gemini-4-neon-xhigh', name: 'Gemini 4 Neon (XHigh)' },
      { id: 'gemini-4-neon-low', name: 'Gemini 4 Neon (Low)' },
      { id: 'gemini-pro-orchestrator-neon', name: 'Orchestrator (Neon)' },
    ]);
    assert.equal(grouped.length, 2);
    assert.equal(grouped[0].id, 'gemini-4-neon');
    assert.equal(grouped[0].name, 'Gemini 4 Neon');
    assert.deepEqual(grouped[0].efforts, ['low', 'high', 'xhigh']);
    assert.equal(grouped[0].defaultEffort, 'high');
    assert.equal(grouped[1].id, 'gemini-pro-orchestrator-neon');
    assert.deepEqual(grouped[1].efforts, []);

    const factory = fakeClientFactory({
      availableModels: [
        { modelId: 'gemini-4-neon-high', name: 'Gemini 4 Neon (High)' },
        { modelId: 'gemini-4-neon-xhigh', name: 'Gemini 4 Neon (XHigh)' },
        { modelId: 'gemini-4-neon-low', name: 'Gemini 4 Neon (Low)' },
      ],
      prompt: async ({ onUpdate }) => {
        onUpdate({ sessionUpdate: 'usage_update', used: 1000, size: 1000000 });
        onUpdate({ sessionUpdate: 'session_info_update', title: 'Auto AGY Title' });
        onUpdate({ sessionUpdate: 'agent_message_chunk', content: { text: 'ok' } });
        return { stopReason: 'end_turn', usage: { inputTokens: 10, outputTokens: 2, cachedReadTokens: 5, totalTokens: 12 } };
      },
    });
    const r1 = createAntigravity({
      directory: tmp.bindings,
      command: '/fake/agy',
      makeClient: factory.makeClient,
      list: async () => grouped,
    });
    await r1.describe(new URLSearchParams('models=1'));
    await r1.bind({ sessionId: 's1', workspace: tmp.workspace, mode: 'plan' });
    const events = [];
    await r1.run(
      { sessionId: 's1', workspace: tmp.workspace, model: 'gemini-4-neon', reasoningEffort: 'xhigh', text: 'go', images: [], signal: new AbortController().signal },
      { emit: e => events.push(e), approve: async () => false },
    );
    assert.ok(factory.calls.some(c => c[0] === 'setMode' && c[2] === 'plan'));
    assert.ok(factory.calls.some(c => c[0] === 'setModel' && c[2] === 'gemini-4-neon-xhigh'));
    assert.deepEqual(events.find(e => e.type === 'title'), { type: 'title', title: 'Auto AGY Title' });
    r1.dispose();

    // Wait for atomic catalog.json flush, then construct a fresh instance — hydrated synchronously with contextWindow!
    await new Promise(resolve => setTimeout(resolve, 40));
    const r2 = createAntigravity({
      directory: tmp.bindings,
      command: '/fake/agy',
      list: () => assert.fail('must hydrate from persisted catalog without calling CLI'),
    });
    const listed = await r2.listModels();
    assert.ok(listed.some(m => m.id === 'gemini-4-neon' && m.reasoning.efforts.length === 3));
    const resolved = await r2.resolveModel(ANTIGRAVITY, 'gemini-4-neon');
    assert.equal(resolved.context.contextWindow, 1000000);
    assert.equal(resolved.reasoning.defaultEffort, 'high');
    r2.dispose();
  } finally {
    await tmp.cleanup();
  }
});

test('setMode persists and updates live session, resolveCommand re-probes on refresh, and history/prune work', async () => {
  const tmp = await makeTemp('orac-agy-ops-');
  try {
    let availableCmd;
    const factory = fakeClientFactory();
    const origMake = factory.makeClient;
    const makeClient = (opts) => {
      const c = origMake(opts);
      c.listSessions = async () => ({
        sessions: [{ sessionId: 'term-1', title: 'CLI Chat', cwd: tmp.workspace, updatedAt: '2026-12-12T10:00:00Z' }],
      });
      c.loadSession = async (params, onUpdate) => {
        onUpdate({ sessionUpdate: 'user_message_chunk', content: { text: 'Hello from terminal' } });
        onUpdate({ sessionUpdate: 'agent_message_chunk', content: { text: 'Hi back' } });
        return { sessionId: params.sessionId, models: { currentModelId: 'gemini-4-neon-high' } };
      };
      c.closeSession = async () => { factory.calls.push(['closeSession']); return {}; };
      return c;
    };

    const route = createAntigravity({
      directory: tmp.bindings,
      command: undefined,
      resolveCommand: () => availableCmd,
      makeClient,
      list: async () => [{ id: 'gemini-4-neon-high', name: 'Gemini 4 Neon (High)' }],
      idleMs: 25,
    });

    assert.equal((await route.describe(new URLSearchParams())).available, false);
    // CLI installed later -> Retry (refresh=1) detects it without DSH restart!
    availableCmd = '/fake/agy';
    const refreshed = await route.describe(new URLSearchParams('models=1&refresh=1'));
    assert.equal(refreshed.available, true);
    assert.equal(refreshed.models.length, 2);

    // History listing & loading.
    const hist = await route.listHistory(tmp.workspace);
    assert.equal(hist.length, 1);
    assert.equal(hist[0].sessionId, 'term-1');
    const loaded = await route.loadHistory('term-1', tmp.workspace);
    assert.equal(loaded.turns.length, 1);
    assert.equal(loaded.turns[0].userText, 'Hello from terminal');
    assert.equal(loaded.turns[0].text, 'Hi back');

    // Bind existing & switch mode + idle graceful closeSession.
    await route.bindExisting({ sessionId: 's-imp', agySessionId: 'term-1', workspace: tmp.workspace, defaultModel: loaded.defaultModel });
    await route.setMode('s-imp', 'auto');
    const info = await route.sessionInfo('s-imp');
    assert.equal(info.mode, 'auto');

    await route.run(
      { sessionId: 's-imp', workspace: tmp.workspace, model: 'agy-default', text: 'continue', images: [], signal: new AbortController().signal },
      { emit: () => {}, approve: async () => false },
    );
    await new Promise(resolve => setTimeout(resolve, 60));
    assert.ok(factory.calls.some(c => c[0] === 'closeSession'), 'graceful idle release calls closeSession');

    // Prune orphans removes dead bindings but keeps catalog.json.
    const pruned = await route.pruneBindings(['other-id']);
    assert.equal(pruned, 1);
    assert.equal(await route.sessionInfo('s-imp'), null);
    route.dispose();
  } finally {
    await tmp.cleanup();
  }
});

test('clamps unsupported reasoningEffort to nearest variant and filters listHistory strictly by canonical cwd', async () => {
  const tmp = await makeTemp('orac-agy-cr-');
  const otherDir = path.join(tmp.root, 'other-work');
  const linkDir = path.join(tmp.root, 'work-link');
  await mkdir(otherDir, { recursive: true });
  const { symlink } = await import('node:fs/promises');
  await symlink(tmp.workspace, linkDir, process.platform === 'win32' ? 'junction' : 'dir');
  try {
    const factory = fakeClientFactory({
      availableModels: [
        { modelId: 'gemini-4-carbon-low', name: 'Gemini 4 Carbon (Low)' },
        { modelId: 'gemini-4-carbon-medium', name: 'Gemini 4 Carbon (Medium)' },
        { modelId: 'gemini-4-carbon-high', name: 'Gemini 4 Carbon (High)' },
      ],
    });
    const origMake = factory.makeClient;
    const makeClient = opts => {
      const c = origMake(opts);
      c.listSessions = async () => ({
        sessions: [
          { sessionId: 'same-link', title: 'Same Via Symlink', cwd: linkDir },
          { sessionId: 'other-ws', title: 'Other Workspace', cwd: otherDir },
          { sessionId: 'deleted-ws', title: 'Deleted Workspace', cwd: path.join(tmp.root, 'missing-dir') },
        ],
      });
      return c;
    };

    const route = createAntigravity({
      directory: tmp.bindings,
      command: '/fake/agy',
      makeClient,
      list: async () => [
        { id: 'gemini-4-carbon-low', name: 'Gemini 4 Carbon (Low)' },
        { id: 'gemini-4-carbon-medium', name: 'Gemini 4 Carbon (Medium)' },
        { id: 'gemini-4-carbon-high', name: 'Gemini 4 Carbon (High)' },
      ],
    });
    await route.describe(new URLSearchParams('models=1'));
    await route.bind({ sessionId: 's-clamp', workspace: tmp.workspace });

    // Switching from a 4-effort model (xhigh) to a 3-effort model clamps cleanly to high.
    await route.run(
      { sessionId: 's-clamp', workspace: tmp.workspace, model: 'gemini-4-carbon', reasoningEffort: 'xhigh', text: 'hi', images: [], signal: new AbortController().signal },
      { emit: () => {}, approve: async () => false },
    );
    assert.ok(factory.calls.some(c => c[0] === 'setModel' && c[2] === 'gemini-4-carbon-high'));

    // listHistory keeps symlink-equivalent workspace sessions and excludes other/deleted workspaces.
    const sessions = await route.listHistory(tmp.workspace);
    assert.deepEqual(sessions.map(s => s.sessionId), ['same-link']);
    route.dispose();
  } finally {
    await tmp.cleanup();
  }
});

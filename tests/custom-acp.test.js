import { test } from 'node:test';
import assert from 'node:assert/strict';
import { chmod, mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

import { AcpError } from '../host/acp.js';
import { createCustomAcpAgent, registerCustomAcpAgents } from '../host/custom-acp.js';

async function makeTemp(prefix) {
  const root = await mkdtemp(path.join(os.tmpdir(), prefix));
  const workspace = path.join(root, 'workspace');
  const bindings = path.join(root, 'bindings');
  await mkdir(workspace, { recursive: true });
  return { root, workspace, bindings, cleanup: () => rm(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 20 }) };
}

function fakeClientFactory(behavior = {}) {
  const calls = [];
  let seq = 0;
  const makeClient = (options) => {
    let running = false;
    const client = {
      options,
      get running() { return running; },
      triggerRequest: (m, p) => options.onRequest(m, p),
      async initialize() {
        calls.push(['initialize']);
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
        calls.push(['newSession', params]);
        return {
          sessionId: `custom-${++seq}`,
          models: {
            currentModelId: 'claude-sonnet-high',
            availableModels: [
              { modelId: 'claude-sonnet-high', name: 'Claude Sonnet (High)' },
              { modelId: 'claude-sonnet-low', name: 'Claude Sonnet (Low)' },
            ],
          },
          modes: { currentModeId: 'default' },
          configOptions: [{ id: 'mode', options: [{ value: 'default' }, { value: 'plan' }] }],
        };
      },
      async resumeSession(params) {
        calls.push(['resumeSession', params]);
        if (behavior.resumeSession) return behavior.resumeSession(params);
        return { sessionId: params.sessionId, models: { currentModelId: 'claude-sonnet-high' } };
      },
      async setModel(sessionId, modelId) {
        calls.push(['setModel', sessionId, modelId]);
        return {};
      },
      async setMode(sessionId, modeId) {
        calls.push(['setMode', sessionId, modeId]);
        return {};
      },
      async closeSession(sessionId) {
        calls.push(['closeSession', sessionId]);
        return {};
      },
      async prompt(params) {
        calls.push(['prompt', params.sessionId, params.blocks]);
        if (behavior.prompt) return behavior.prompt(params, client);
        params.onUpdate?.({ sessionUpdate: 'agent_thought_chunk', content: { text: 'thinking' } });
        params.onUpdate?.({
          sessionUpdate: 'tool_call', toolCallId: 't1', title: 'Edit app.js', status: 'completed',
          content: [{ type: 'diff', path: 'app.js', oldText: 'a\n', newText: 'b\n' }],
        });
        params.onUpdate?.({ sessionUpdate: 'agent_message_chunk', content: { text: 'Done!' } });
        return { stopReason: 'end_turn', usage: { inputTokens: 20, outputTokens: 5 } };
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

test('createCustomAcpAgent discovers models via ACP, streams tools/diffs, resumes across restarts, and never resets on failure', async () => {
  const tmp = await makeTemp('orac-custom-');
  try {
    const spec = {
      id: 'claude-code',
      provider: 'acp:claude-code',
      name: 'Claude Code',
      command: '/fake/claude-acp',
      args: ['--acp'],
      description: 'Local Claude Code via ACP',
    };
    const f1 = fakeClientFactory();
    const a1 = createCustomAcpAgent({ spec, directory: tmp.bindings, makeClient: f1.makeClient, resolveCommand: () => '/fake/claude-acp' });

    const desc = await a1.describe(new URLSearchParams('models=1'));
    assert.equal(desc.available, true);
    assert.ok(desc.models.some(m => m.id === 'claude-sonnet' && m.efforts.includes('high')));

    await a1.bind({ sessionId: 's1', workspace: tmp.workspace, mode: 'plan' });
    const events = [];
    await a1.run(
      { sessionId: 's1', workspace: tmp.workspace, model: 'claude-sonnet', reasoningEffort: 'low', text: 'fix', images: [], signal: new AbortController().signal },
      { emit: e => events.push(e), approve: async () => true },
    );
    assert.ok(f1.calls.some(c => c[0] === 'setMode' && c[2] === 'plan'));
    assert.ok(f1.calls.some(c => c[0] === 'setModel' && c[2] === 'claude-sonnet-low'));
    assert.equal(events.find(e => e.type === 'tool').diff.before, 'a\n');

    // Out-of-range reasoningEffort ('xhigh' when model has ['low', 'high']) clamps to 'high'.
    await a1.run(
      { sessionId: 's1', workspace: tmp.workspace, model: 'claude-sonnet', reasoningEffort: 'xhigh', text: 'more', images: [], signal: new AbortController().signal },
      { emit: () => {}, approve: async () => false },
    );
    assert.ok(f1.calls.some(c => c[0] === 'setModel' && c[2] === 'claude-sonnet-high'));
    a1.dispose();

    // Restart: resumes same session ID without calling newSession.
    const f2 = fakeClientFactory();
    const a2 = createCustomAcpAgent({ spec, directory: tmp.bindings, makeClient: f2.makeClient, resolveCommand: () => '/fake/claude-acp' });
    await a2.run(
      { sessionId: 's1', workspace: tmp.workspace, model: 'acp-default', text: 'next', images: [], signal: new AbortController().signal },
      { emit: () => {}, approve: async () => false },
    );
    assert.equal(f2.calls.some(c => c[0] === 'newSession'), false);
    assert.ok(f2.calls.some(c => c[0] === 'resumeSession' && c[1].sessionId === 'custom-2'));
    a2.dispose();

    // Resume failure (-32002) rejects without creating a new session.
    const f3 = fakeClientFactory({ resumeSession: async () => { throw new AcpError('missing', -32002); } });
    const a3 = createCustomAcpAgent({ spec, directory: tmp.bindings, makeClient: f3.makeClient, resolveCommand: () => '/fake/claude-acp' });
    await assert.rejects(
      a3.run(
        { sessionId: 's1', workspace: tmp.workspace, model: 'acp-default', text: 'again', images: [], signal: new AbortController().signal },
        { emit: () => {}, approve: async () => false },
      ),
      /无法恢复原会话/,
    );
    assert.equal(f3.calls.some(c => c[0] === 'newSession'), false);
    a3.dispose();
  } finally {
    await tmp.cleanup();
  }
});

test('registerCustomAcpAgents skips reserved/invalid IDs and serves /api/dsh-orac/custom routes', async () => {
  const tmp = await makeTemp('orac-custom-reg-');
  try {
    const bin = path.join(tmp.root, 'my-acp');
    await writeFile(bin, '#!/bin/sh\nexit 0\n');
    await chmod(bin, 0o755);

    const routes = new Map();
    const adapters = new Map();
    const selections = [];
    const effects = [];
    const agent = {
      session: { header: { cwd: tmp.workspace }, snapshotEvents: () => [] },
      model: { select: s => selections.push(s) },
    };
    const ctx = {
      profileContext: { dir: tmp.root },
      agents: { get: id => (id === 's1' ? agent : undefined) },
      workspaceRegistry: { get: id => (id === 'w1' ? { path: tmp.workspace, sessionIds: ['s1'] } : undefined) },
      llm: {
        registerAdapter: (names, adapter) => adapters.set(names[0], adapter),
        resolveCallConfig: async () => {},
      },
      connection: { fetch: { register: route => { routes.set(route.path, route); return () => {}; } } },
      effect: fn => effects.push(fn()),
    };

    const hub = registerCustomAcpAgents(ctx, {
      acpAgents: [
        { id: 'codex', name: 'Reserved', command: bin }, // rejected (reserved)
        { id: 'Bad ID!', name: 'Invalid', command: bin }, // rejected (invalid slug)
        { id: 'gemini-cli', name: 'Gemini CLI', command: bin, args: ['acp'] },
        { id: 'gemini-cli', name: 'Duplicate', command: bin }, // rejected (duplicate)
      ],
    });

    assert.equal(hub.list().length, 1);
    assert.ok(adapters.has('acp:gemini-cli'));
    assert.ok(routes.has('/api/dsh-orac/custom'));
    assert.ok(routes.has('/api/dsh-orac/custom/gemini-cli'));

    const listRes = await routes.get('/api/dsh-orac/custom').fetch(new Request('http://localhost/api/dsh-orac/custom'));
    const listBody = await listRes.json();
    assert.equal(listBody.ok, true);
    assert.equal(listBody.agents.length, 1);
    assert.equal(listBody.agents[0].id, 'gemini-cli');
    assert.equal(listBody.agents[0].available, true);

    const bindRes = await routes.get('/api/dsh-orac/custom/gemini-cli').fetch(new Request('http://localhost/api/dsh-orac/custom/gemini-cli', {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ sessionId: 's1', workspaceId: 'w1', model: 'acp-default' }),
    }));
    assert.equal(bindRes.status, 200);
    assert.deepEqual(selections, [{ provider: 'acp:gemini-cli', model: 'acp-default' }]);

    effects.forEach(fn => fn());
  } finally {
    await tmp.cleanup();
  }
});

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { chmod, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

import {
  ClaudeProcess,
  createClaudeCode,
  findClaudeCode,
  normalizeClaudeModels,
  registerClaudeCode,
} from '../host/claude-code.js';
import { CLAUDE_CODE } from '../host/route.js';

async function makeTemp(prefix) {
  const root = await mkdtemp(path.join(os.tmpdir(), prefix));
  const workspace = path.join(root, 'workspace');
  const bindings = path.join(root, 'bindings');
  await mkdir(workspace, { recursive: true });
  return { root, workspace, bindings, cleanup: () => rm(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 20 }) };
}

function fakeClaudeFactory(behavior = {}) {
  const calls = [];
  const clients = [];

  const makeClient = options => {
    let running = false;
    const client = {
      options,
      get running() { return running; },
      stopped: false,
      triggerControl: req => options.onControlRequest?.(req),
      async initialize() {
        calls.push(['initialize', options]);
        running = true;
        if (behavior.initialize) return behavior.initialize(options, client);
        return {
          models: behavior.models ?? [
            { value: 'default', resolvedModel: 'claude-sonnet-4-6', displayName: 'Default', supportedEffortLevels: ['low', 'medium', 'high', 'max'] },
            { value: 'claude-opus-4-6', displayName: 'Claude Opus 4.6', supportedEffortLevels: ['medium', 'high', 'max'] },
          ],
        };
      },
      async setModel(model) {
        calls.push(['setModel', model]);
        return {};
      },
      async setPermissionMode(mode) {
        calls.push(['setPermissionMode', mode]);
        return {};
      },
      async interrupt() {
        calls.push(['interrupt']);
      },
      async sendTurn({ content, signal, onMessage }) {
        calls.push(['sendTurn', content]);
        if (behavior.sendTurn) return behavior.sendTurn({ content, signal, onMessage, client, options });
        const sid = options.resumeId || 'cc-sess-1';
        onMessage({ type: 'system', subtype: 'init', session_id: sid });
        onMessage({ type: 'stream_event', event: { type: 'content_block_delta', delta: { type: 'thinking_delta', thinking: 'plan...' } } });
        onMessage({ type: 'stream_event', event: { type: 'content_block_delta', delta: { type: 'text_delta', text: 'Done.' } } });
        return {
          type: 'result',
          subtype: 'success',
          session_id: sid,
          result: 'Done.',
          usage: { input_tokens: 100, output_tokens: 20, cache_read_input_tokens: 50 },
          modelUsage: { 'claude-sonnet-4-6': { contextWindow: 200000 } },
        };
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

test('findClaudeCode resolves executable files and ignores non-executable or missing paths', async () => {
  const tmp = await makeTemp('orac-cc-find-');
  try {
    const bin = path.join(tmp.root, 'claude');
    await writeFile(bin, '#!/bin/sh\nexit 0\n');
    await chmod(bin, 0o644);
    if (process.platform !== 'win32') assert.equal(findClaudeCode(bin), undefined);
    await chmod(bin, 0o755);
    assert.equal(findClaudeCode(bin), bin);
    assert.equal(findClaudeCode(tmp.root), undefined);
    assert.equal(findClaudeCode(path.join(tmp.root, 'missing')), undefined);
  } finally {
    await tmp.cleanup();
  }
});

test('normalizeClaudeModels maps default, preserves efforts and deduplicates entries', () => {
  const list = normalizeClaudeModels([
    { value: 'default', resolvedModel: 'claude-sonnet-4-6', supportedEffortLevels: ['low', 'medium', 'high', 'max'] },
    { value: 'claude-opus-4-6[1m]', displayName: 'Opus 4.6 (1M)', supportedEffortLevels: ['high', 'max'] },
    { value: 'claude-opus-4-6[1m]', displayName: 'Duplicate' },
    { value: 'bad id with spaces' },
  ]);
  assert.equal(list.length, 2);
  assert.equal(list[0].id, 'claude-default');
  assert.match(list[0].name, /claude-sonnet-4-6/);
  assert.deepEqual(list[0].efforts, ['low', 'medium', 'high', 'max']);
  assert.equal(list[0].defaultEffort, 'high');
  assert.equal(list[1].id, 'claude-opus-4-6[1m]');
  assert.equal(list[1].name, 'Opus 4.6 (1M)');
});

test('describe caches discovery on disk, emits onCatalogChange, and classifies login vs generic errors', async () => {
  const tmp = await makeTemp('orac-cc-desc-');
  try {
    let calls = 0;
    let catalogEvents = 0;
    let discoverImpl = async () => {
      calls += 1;
      return normalizeClaudeModels([
        { value: 'default', resolvedModel: 'claude-sonnet-4-6', supportedEffortLevels: ['medium', 'high'] },
        { value: 'claude-opus-4-6', displayName: 'Claude Opus 4.6', supportedEffortLevels: ['high', 'max'] },
      ]);
    };
    const route = createClaudeCode({
      directory: tmp.bindings,
      command: '/fake/claude',
      onCatalogChange: () => { catalogEvents += 1; },
      list: () => discoverImpl(),
    });

    const initial = await route.describe(new URLSearchParams());
    assert.equal(initial.available, true);
    assert.equal(initial.cached, false);
    assert.equal(calls, 0);

    const fetched = await route.describe(new URLSearchParams('models=1'));
    assert.equal(fetched.error, undefined);
    assert.equal(fetched.cached, true);
    assert.equal(fetched.models.length, 2);
    assert.equal(calls, 1);
    assert.equal(catalogEvents, 1);
    assert.deepEqual(route.status(), { available: true, models: 1 });

    // Cached repeat does not re-run discovery.
    await route.describe(new URLSearchParams('models=1'));
    assert.equal(calls, 1);

    // Wait briefly for serialized disk catalog save, then verify fresh instance hydrates synchronously.
    await new Promise(r => setTimeout(r, 30));
    const rehydrated = createClaudeCode({
      directory: tmp.bindings,
      command: '/fake/claude',
      list: () => assert.fail('must hydrate from catalog.json without calling list'),
    });
    const hydratedDesc = await rehydrated.describe(new URLSearchParams('models=1'));
    assert.equal(hydratedDesc.cached, true);
    assert.equal(hydratedDesc.models.length, 2);
    rehydrated.dispose();

    // Login error classification
    discoverImpl = async () => {
      calls += 1;
      throw new Error('Not logged in. Please run claude login.');
    };
    const loginErr = await route.describe(new URLSearchParams('models=1&refresh=1'));
    assert.equal(loginErr.error, 'login');

    // Generic error classification
    discoverImpl = async () => {
      calls += 1;
      throw new Error('spawn timeout');
    };
    const genErr = await route.describe(new URLSearchParams('models=1&refresh=1'));
    assert.equal(genErr.error, 'models');
    route.dispose();
  } finally {
    await tmp.cleanup();
  }
});

test('streams thinking, Edit tool diffs, text and usage, reuses child, switches model/mode, and bridges approval + AskUserQuestion', async () => {
  const tmp = await makeTemp('orac-cc-run-');
  try {
    let turnNo = 0;
    const approvals = [];
    const asked = [];
    const { makeClient, calls } = fakeClaudeFactory({
      async sendTurn({ onMessage, client, options }) {
        turnNo += 1;
        const sid = options.resumeId || 'cc-thread-1';
        onMessage({ type: 'system', subtype: 'init', session_id: sid });
        if (turnNo === 1) {
          // Inbound tool permission check + AskUserQuestion
          const allowResp = await client.triggerControl({
            subtype: 'can_use_tool',
            tool_use_id: 'tu-1',
            tool_name: 'Edit',
            input: { file_path: 'src/a.js', old_string: 'old', new_string: 'new' },
          });
          assert.equal(allowResp.behavior, 'allow');

          const askResp = await client.triggerControl({
            subtype: 'can_use_tool',
            tool_use_id: 'tu-ask',
            tool_name: 'AskUserQuestion',
            input: {
              questions: [{
                id: 'q1',
                header: 'Mode',
                question: 'Pick target?',
                options: [{ label: 'Fast', description: 'Quick run' }],
              }],
            },
          });
          assert.equal(askResp.behavior, 'allow');
          assert.equal(askResp.updatedInput.answers['Pick target?'], 'Fast');

          onMessage({
            type: 'assistant',
            message: {
              id: 'm1',
              content: [{ type: 'tool_use', id: 'tu-1', name: 'Edit', input: { file_path: 'src/a.js', old_string: 'old', new_string: 'new' } }],
            },
          });
          onMessage({
            type: 'user',
            message: { content: [{ type: 'tool_result', tool_use_id: 'tu-1', content: 'Updated src/a.js' }] },
          });
          onMessage({ type: 'stream_event', event: { type: 'content_block_delta', delta: { type: 'thinking_delta', thinking: 'checking' } } });
          onMessage({ type: 'stream_event', event: { type: 'content_block_delta', delta: { type: 'text_delta', text: 'All set.' } } });
        } else {
          onMessage({ type: 'stream_event', event: { type: 'content_block_delta', delta: { type: 'text_delta', text: 'Turn 2.' } } });
        }
        return {
          type: 'result',
          subtype: 'success',
          session_id: sid,
          result: turnNo === 1 ? 'All set.' : 'Turn 2.',
          usage: { input_tokens: 120, output_tokens: 30, cache_read_input_tokens: 80 },
          modelUsage: { 'claude-sonnet-4-6': { contextWindow: 200000 } },
        };
      },
    });

    const route = createClaudeCode({ directory: tmp.bindings, command: '/fake/claude', makeClient });
    await route.bind({ sessionId: 'dsh-1', workspace: tmp.workspace, mode: 'default' });

    const events = [];
    await route.run({
      sessionId: 'dsh-1',
      workspace: tmp.workspace,
      model: 'claude-default',
      text: 'edit a.js',
      images: [],
      signal: new AbortController().signal,
    }, {
      emit: ev => events.push(ev),
      approve: async item => { approvals.push(item); return true; },
      ask: async input => {
        asked.push(input);
        assert.equal(input.type, 'toolInput');
        return { q1: ['Fast'] };
      },
    });

    assert.equal(approvals.length, 1);
    assert.equal(approvals[0].name, 'Edit');
    assert.equal(approvals[0].path, 'src/a.js');
    assert.deepEqual(approvals[0].change, { before: 'old', after: 'new' });
    assert.equal(asked.length, 1);

    assert.ok(events.some(e => e.type === 'tool' && e.status === 'running' && e.diff?.after === 'new'));
    assert.ok(events.some(e => e.type === 'tool' && e.status === 'completed' && e.output === 'Updated src/a.js'));
    assert.ok(events.some(e => e.type === 'reasoning' && e.text === 'checking'));
    assert.ok(events.some(e => e.type === 'text' && e.text === 'All set.'));
    assert.ok(events.some(e => e.type === 'usage' && e.usage.cacheReadTokens === 80));

    // Mode switch calls setPermissionMode on live idle child and persists mode.
    await route.setMode('dsh-1', 'plan');
    assert.ok(calls.some(c => c[0] === 'setPermissionMode' && c[1] === 'plan'));
    const info = await route.sessionInfo('dsh-1');
    assert.equal(info.mode, 'plan');

    // Second turn with different model uses live setModel without spawning a new process.
    const events2 = [];
    await route.run({
      sessionId: 'dsh-1',
      workspace: tmp.workspace,
      model: 'claude-opus-4-6',
      reasoningEffort: 'high',
      text: 'next',
      images: [],
      signal: new AbortController().signal,
    }, {
      emit: ev => events2.push(ev),
      approve: async () => false,
      ask: async () => ({}),
    });
    assert.ok(calls.some(c => c[0] === 'setModel' && c[1] === 'claude-opus-4-6'));
    assert.equal(calls.filter(c => c[0] === 'initialize').length, 1, 'reuses live child on same effort');
    assert.ok(events2.some(e => e.type === 'text' && e.text === 'Turn 2.'));
    route.dispose();
  } finally {
    await tmp.cleanup();
  }
});

test('resumes persisted session cross-process via --resume and never silently accepts a different session', async () => {
  const tmp = await makeTemp('orac-cc-resume-');
  try {
    const resumeIds = [];
    const { makeClient } = fakeClaudeFactory({
      async sendTurn({ onMessage, options }) {
        resumeIds.push(options.resumeId ?? null);
        const sid = 'cc-original';
        onMessage({ type: 'system', subtype: 'init', session_id: sid });
        onMessage({ type: 'stream_event', event: { type: 'content_block_delta', delta: { type: 'text_delta', text: 'ok' } } });
        return { type: 'result', subtype: 'success', session_id: sid, result: 'ok' };
      },
    });
    const route1 = createClaudeCode({ directory: tmp.bindings, command: '/fake/claude', makeClient, idleMs: 25 });
    await route1.bind({ sessionId: 'dsh-r1', workspace: tmp.workspace });
    await route1.run({
      sessionId: 'dsh-r1', workspace: tmp.workspace, model: 'claude-default', text: 'hi', images: [],
      signal: new AbortController().signal,
    }, { emit: () => {}, approve: async () => false, ask: async () => ({}) });
    route1.dispose();

    // Fresh instance resumes saved session ID.
    const route2 = createClaudeCode({ directory: tmp.bindings, command: '/fake/claude', makeClient });
    await route2.run({
      sessionId: 'dsh-r1', workspace: tmp.workspace, model: 'claude-default', text: 'again', images: [],
      signal: new AbortController().signal,
    }, { emit: () => {}, approve: async () => false, ask: async () => ({}) });
    assert.deepEqual(resumeIds, [null, 'cc-original']);
    route2.dispose();

    // If CLI returns a DIFFERENT session_id on resume, fail loudly (never silently fork).
    const mismatchFactory = fakeClaudeFactory({
      async sendTurn({ onMessage }) {
        onMessage({ type: 'system', subtype: 'init', session_id: 'cc-wrong-new-session' });
        return { type: 'result', subtype: 'success', session_id: 'cc-wrong-new-session', result: 'wrong' };
      },
    });
    const route3 = createClaudeCode({ directory: tmp.bindings, command: '/fake/claude', makeClient: mismatchFactory.makeClient });
    await assert.rejects(
      route3.run({
        sessionId: 'dsh-r1', workspace: tmp.workspace, model: 'claude-default', text: 'check', images: [],
        signal: new AbortController().signal,
      }, { emit: () => {}, approve: async () => false, ask: async () => ({}) }),
      /不同的会话/,
    );
    route3.dispose();
  } finally {
    await tmp.cleanup();
  }
});

test('ClaudeProcess speaks real bidirectional NDJSON stdio protocol and strips CLAUDECODE env', async () => {
  const tmp = await makeTemp('orac-cc-proc-');
  try {
    const fakeScript = path.join(tmp.root, 'fake-claude.mjs');
    await writeFile(fakeScript, `#!/usr/bin/env node
import readline from 'node:readline';
const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
const send = obj => process.stdout.write(JSON.stringify(obj) + '\\n');
let permAck = null;
rl.on('line', line => {
  const msg = JSON.parse(line);
  if (msg.type === 'control_request' && msg.request?.subtype === 'initialize') {
    send({
      type: 'control_response',
      response: {
        subtype: 'success',
        request_id: msg.request_id,
        response: {
          envHadClaudeCode: Boolean(process.env.CLAUDECODE),
          models: [{ value: 'default', resolvedModel: 'claude-sonnet-4-6', supportedEffortLevels: ['low', 'high'] }],
        },
      },
    });
  } else if (msg.type === 'user') {
    send({ type: 'system', subtype: 'init', session_id: 'real-stdio-1' });
    send({
      type: 'control_request',
      request_id: 'srv-1',
      request: { subtype: 'can_use_tool', tool_name: 'Bash', tool_use_id: 'b1', input: { command: 'echo hi' } },
    });
  } else if (msg.type === 'control_response' && msg.response?.request_id === 'srv-1') {
    permAck = msg.response.response?.behavior;
    send({ type: 'stream_event', event: { type: 'content_block_delta', delta: { type: 'text_delta', text: 'perm=' + permAck } } });
    send({ type: 'result', subtype: 'success', session_id: 'real-stdio-1', result: 'perm=' + permAck });
  }
});
`);
    await chmod(fakeScript, 0o755);

    const prevEnv = process.env.CLAUDECODE;
    process.env.CLAUDECODE = '1';
    try {
      const seenControls = [];
      const proc = new ClaudeProcess({
        command: process.execPath,
        commandArgs: [fakeScript],
        cwd: tmp.workspace,
        onControlRequest: async req => {
          seenControls.push(req);
          return { behavior: 'allow', updatedInput: req.input };
        },
      });
      const init = await proc.initialize();
      assert.equal(init.envHadClaudeCode, false, 'CLAUDECODE env var must be stripped');
      assert.equal(init.models.length, 1);

      const deltas = [];
      const res = await proc.sendTurn({
        content: [{ type: 'text', text: 'run echo' }],
        onMessage: m => {
          if (m.type === 'stream_event') deltas.push(m.event?.delta?.text);
        },
      });
      assert.equal(seenControls.length, 1);
      assert.equal(seenControls[0].tool_name, 'Bash');
      assert.deepEqual(deltas, ['perm=allow']);
      assert.equal(res.session_id, 'real-stdio-1');
      proc.stop();
    } finally {
      if (prevEnv === undefined) delete process.env.CLAUDECODE;
      else process.env.CLAUDECODE = prevEnv;
    }
  } finally {
    await tmp.cleanup();
  }
});

test('pruneBindings cleans orphaned sessions while keeping catalog.json and registerClaudeCode wires adapter + picker', async () => {
  const tmp = await makeTemp('orac-cc-reg-');
  try {
    const route = createClaudeCode({ directory: tmp.bindings, command: '/fake/claude' });
    await route.bind({ sessionId: 'keep-1', workspace: tmp.workspace });
    await route.bind({ sessionId: 'drop-1', workspace: tmp.workspace });
    await writeFile(path.join(tmp.bindings, 'catalog.json'), JSON.stringify({ models: [], fetchedAt: Date.now() }));
    const removed = await route.pruneBindings(new Set(['keep-1']));
    assert.equal(removed, 1);
    assert.ok(await route.sessionInfo('keep-1'));
    assert.equal(await route.sessionInfo('drop-1'), null);
    assert.ok(await readFile(path.join(tmp.bindings, 'catalog.json'), 'utf8'));
    route.dispose();

    const adapters = new Map();
    const routes = new Map();
    const disposers = [];
    const ctx = {
      profileContext: { dir: tmp.root },
      llm: { registerAdapter: (ids, adapter) => adapters.set(ids[0], adapter), resolveCallConfig: async () => {} },
      connection: { fetch: { register: r => { routes.set(r.path, r); return () => routes.delete(r.path); } } },
      effect: fn => { const d = fn(); if (typeof d === 'function') disposers.push(d); },
    };
    registerClaudeCode(ctx, { claudeCodeCommand: '/nonexistent/claude' });
    assert.ok(adapters.has(CLAUDE_CODE));
    assert.ok(routes.has('/api/dsh-orac/claude-code'));
    disposers.forEach(d => d());
  } finally {
    await tmp.cleanup();
  }
});

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { chmod, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

import {
  CodexAppServerClient,
  createCodexCli,
  findCodexCli,
  normalizeCodexCliModels,
  registerCodexCli,
} from '../host/codex-cli.js';
import { CODEX_CLI } from '../host/route.js';

async function makeTemp(prefix) {
  const root = await mkdtemp(path.join(os.tmpdir(), prefix));
  const workspace = path.join(root, 'workspace');
  const bindings = path.join(root, 'bindings');
  await mkdir(workspace, { recursive: true });
  return { root, workspace, bindings, cleanup: () => rm(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 20 }) };
}

function fakeCodexFactory(behavior = {}) {
  const calls = [];
  const clients = [];

  const makeClient = options => {
    let running = false;
    const client = {
      options,
      get running() { return running; },
      stopped: false,
      triggerNotification: (method, params) => options.onNotification?.(method, params),
      triggerRequest: (method, params) => options.onRequest?.(method, params),
      async request(method, params) {
        calls.push([method, params]);
        if (method === 'initialize') {
          running = true;
          return { serverInfo: { name: 'codex-app-server', version: '0.172.0' } };
        }
        if (method === 'model/list') {
          if (behavior.modelList) return behavior.modelList();
          return {
            data: [
              {
                id: 'gpt-6.2-sol',
                displayName: 'gpt-6.2-sol',
                isDefault: true,
                hidden: false,
                defaultReasoningEffort: 'high',
                supportedReasoningEfforts: [{ reasoningEffort: 'minimal' }, { reasoningEffort: 'low' }, { reasoningEffort: 'high' }],
              },
              {
                id: 'gpt-6.2-astra',
                displayName: 'gpt-6.2-astra',
                isDefault: false,
                hidden: false,
                defaultReasoningEffort: 'medium',
                supportedReasoningEfforts: [{ reasoningEffort: 'low' }, { reasoningEffort: 'medium' }, { reasoningEffort: 'high' }],
              },
              { id: 'hidden-model', hidden: true },
            ],
          };
        }
        if (method === 'thread/start') {
          if (behavior.threadStart) return behavior.threadStart(params, client);
          return { thread: { id: 'thr-1' } };
        }
        if (method === 'thread/resume') {
          if (behavior.threadResume) return behavior.threadResume(params, client);
          return { thread: { id: params.threadId } };
        }
        if (method === 'turn/start') {
          if (behavior.turnStart) return behavior.turnStart(params, client);
          queueMicrotask(() => {
            client.triggerNotification('turn/started', { threadId: params.threadId, turn: { id: 'turn-1' } });
            client.triggerNotification('item/reasoning/summaryTextDelta', { threadId: params.threadId, turnId: 'turn-1', itemId: 'r1', delta: 'thinking' });
            client.triggerNotification('item/agentMessage/delta', { threadId: params.threadId, turnId: 'turn-1', itemId: 'm1', delta: 'Hello!' });
            client.triggerNotification('item/completed', { threadId: params.threadId, turnId: 'turn-1', item: { id: 'm1', type: 'agentMessage', text: 'Hello!' } });
            client.triggerNotification('thread/tokenUsage/updated', {
              threadId: params.threadId,
              tokenUsage: {
                last: { inputTokens: 80, outputTokens: 15, totalTokens: 95, cachedInputTokens: 40 },
                modelContextWindow: 256000,
              },
            });
            client.triggerNotification('turn/completed', { threadId: params.threadId, turn: { id: 'turn-1', status: 'completed' } });
          });
          return { turn: { id: 'turn-1' } };
        }
        if (method === 'turn/interrupt') {
          return {};
        }
        return {};
      },
      notify(method, params) {
        calls.push(['notify:' + method, params]);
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

test('findCodexCli resolves executable files and ignores non-executable or missing paths', async () => {
  const tmp = await makeTemp('orac-cx-find-');
  try {
    const bin = path.join(tmp.root, 'codex');
    await writeFile(bin, '#!/bin/sh\nexit 0\n');
    await chmod(bin, 0o644);
    if (process.platform !== 'win32') assert.equal(findCodexCli(bin), undefined);
    await chmod(bin, 0o755);
    assert.equal(findCodexCli(bin), bin);
    assert.equal(findCodexCli(tmp.root), undefined);
  } finally {
    await tmp.cleanup();
  }
});

test('normalizeCodexCliModels filters hidden models and preserves efforts and isDefault', () => {
  const list = normalizeCodexCliModels([
    {
      id: 'gpt-6.2-sol',
      displayName: 'GPT-6.2 Sol',
      isDefault: true,
      hidden: false,
      defaultReasoningEffort: 'high',
      supportedReasoningEfforts: [{ reasoningEffort: 'low' }, { reasoningEffort: 'high' }, { reasoningEffort: 'xhigh' }],
    },
    { id: 'secret-hidden', hidden: true },
    { id: 'gpt-6.2-sol', displayName: 'Duplicate' },
  ]);
  assert.equal(list.length, 1);
  assert.equal(list[0].id, 'gpt-6.2-sol');
  assert.equal(list[0].name, 'GPT-6.2 Sol');
  assert.equal(list[0].isDefault, true);
  assert.deepEqual(list[0].efforts, ['low', 'high', 'xhigh']);
  assert.equal(list[0].defaultEffort, 'high');
});

test('describe discovers via app-server model/list, caches to catalog.json, emits onCatalogChange, and classifies login errors', async () => {
  const tmp = await makeTemp('orac-cx-desc-');
  try {
    let catalogEvents = 0;
    const { makeClient, calls } = fakeCodexFactory();
    const route = createCodexCli({
      directory: tmp.bindings,
      command: '/fake/codex',
      makeClient,
      onCatalogChange: () => { catalogEvents += 1; },
    });

    const initial = await route.describe(new URLSearchParams());
    assert.equal(initial.available, true);
    assert.equal(initial.cached, false);
    assert.equal(calls.length, 0);

    const fetched = await route.describe(new URLSearchParams('models=1'));
    assert.equal(fetched.error, undefined);
    assert.equal(fetched.cached, true);
    assert.deepEqual(fetched.models.map(m => m.id), ['gpt-6.2-sol', 'gpt-6.2-astra']);
    assert.equal(catalogEvents, 1);
    assert.deepEqual(route.status(), { available: true, models: 2 });

    // Default model selection picks isDefault + its defaultEffort.
    const picked = await route.model({});
    assert.deepEqual(picked, { model: 'gpt-6.2-sol', reasoningEffort: 'high' });

    // Rehydrate synchronously from disk catalog.json without calling app-server again.
    await new Promise(r => setTimeout(r, 30));
    const rehydrated = createCodexCli({
      directory: tmp.bindings,
      command: '/fake/codex',
      list: () => assert.fail('must hydrate from catalog.json'),
    });
    const hydratedDesc = await rehydrated.describe(new URLSearchParams('models=1'));
    assert.equal(hydratedDesc.cached, true);
    assert.equal(hydratedDesc.models.length, 2);
    rehydrated.dispose();

    // Login error maps to 'login'.
    const authRoute = createCodexCli({
      directory: path.join(tmp.root, 'auth-bindings'),
      command: '/fake/codex',
      list: async () => { throw new Error('Unauthorized: please run codex login'); },
    });
    const errDesc = await authRoute.describe(new URLSearchParams('models=1&refresh=1'));
    assert.equal(errDesc.error, 'login');
    authRoute.dispose();
    route.dispose();
  } finally {
    await tmp.cleanup();
  }
});

test('streams reasoning, tools, diffs, text, usage, handles approvals + requestUserInput, and applies plan/auto modes', async () => {
  const tmp = await makeTemp('orac-cx-run-');
  try {
    const approvals = [];
    const asked = [];
    const { makeClient, calls } = fakeCodexFactory({
      turnStart(params, client) {
        (async () => {
          client.triggerNotification('turn/started', { threadId: params.threadId, turn: { id: 't-1' } });
          client.triggerNotification('item/started', {
            threadId: params.threadId, turnId: 't-1',
            item: { id: 'cmd-1', type: 'commandExecution', command: ['npm', 'test'] },
          });
          const cmdDecision = await client.triggerRequest('item/commandExecution/requestApproval', {
            itemId: 'cmd-1', command: ['npm', 'test'], cwd: tmp.workspace,
          });
          assert.deepEqual(cmdDecision, { decision: 'accept' });

          const fileDecision = await client.triggerRequest('item/fileChange/requestApproval', {
            itemId: 'fc-1',
            changes: [{ path: 'src/app.js', diff: '@@ -1 +1 @@\n-a\n+b' }],
          });
          assert.deepEqual(fileDecision, { decision: 'decline' });

          const changes = [
            { path: 'a.txt', diff: '--- a/a.txt\n+++ b/a.txt\n@@ -1 +1,2 @@\n-a\n+b\n+c' },
            { path: 'b.txt', kind: { type: 'add' }, diff: 'first\nsecond\n' },
            { path: 'c.txt', kind: { type: 'delete' }, diff: 'old\n' },
            { path: 'd.txt', diff: '@@ -0,0 +1,2 @@\n+' + 'x'.repeat(20_000) + '\n+last line' },
          ];
          const edit = { id: 'fc-2', type: 'fileChange', changes };
          const ids = { threadId: params.threadId, turnId: 't-1' };
          client.triggerNotification('item/started', { ...ids, item: edit });
          client.triggerNotification('item/fileChange/patchUpdated', { ...ids, itemId: edit.id, changes });
          client.triggerNotification('item/completed', { ...ids, item: { ...edit, status: 'completed' } });

          const userInput = await client.triggerRequest('item/tool/requestUserInput', {
            itemId: 'q-call',
            questions: [{ id: 'env', header: 'Env', question: 'Target env?', options: [{ label: 'dev' }] }],
          });
          assert.deepEqual(userInput, { answers: { env: { answers: ['dev'] } } });

          client.triggerNotification('item/completed', {
            threadId: params.threadId, turnId: 't-1',
            item: { id: 'cmd-1', type: 'commandExecution', status: 'completed', aggregatedOutput: 'PASS' },
          });
          client.triggerNotification('item/reasoning/textDelta', { threadId: params.threadId, turnId: 't-1', itemId: 'r1', delta: 'analyzing' });
          client.triggerNotification('item/agentMessage/delta', { threadId: params.threadId, turnId: 't-1', itemId: 'm1', delta: 'All green.' });
          client.triggerNotification('item/completed', { threadId: params.threadId, turnId: 't-1', item: { id: 'm1', type: 'agentMessage', text: 'All green.' } });
          client.triggerNotification('thread/tokenUsage/updated', {
            threadId: params.threadId,
            tokenUsage: { last: { inputTokens: 50, outputTokens: 10, totalTokens: 60, cachedInputTokens: 20 }, modelContextWindow: 200000 },
          });
          client.triggerNotification('turn/completed', { threadId: params.threadId, turn: { id: 't-1', status: 'completed' } });
        })();
        return { turn: { id: 't-1' } };
      },
    });

    const route = createCodexCli({ directory: tmp.bindings, command: '/fake/codex', makeClient });
    await route.describe(new URLSearchParams('models=1'));
    await route.bind({ sessionId: 'dsh-c1', workspace: tmp.workspace, mode: 'plan' });

    const events = [];
    await route.run({
      sessionId: 'dsh-c1',
      workspace: tmp.workspace,
      model: 'gpt-6.2-sol',
      reasoningEffort: 'minimal',
      text: 'plan tests',
      images: [],
      signal: new AbortController().signal,
    }, {
      emit: ev => events.push(ev),
      approve: async item => {
        approvals.push(item);
        return item.name === 'command_execution';
      },
      ask: async input => {
        asked.push(input);
        assert.equal(input.type, 'toolInput');
        return { env: ['dev'] };
      },
    });

    const turnStartCall = calls.find(c => c[0] === 'turn/start')[1];
    assert.equal(turnStartCall.effort, 'minimal', 'supported effort like minimal is preserved verbatim');
    assert.deepEqual(turnStartCall.sandboxPolicy, { type: 'readOnly' });
    assert.equal(turnStartCall.collaborationMode.mode, 'plan');

    assert.equal(approvals.length, 2);
    assert.equal(approvals[0].command, 'npm test');
    assert.equal(approvals[1].path, 'src/app.js');
    assert.match(approvals[1].change.text, /\+b/);
    assert.equal(approvals[1].change.added, 1);
    assert.equal(approvals[1].change.removed, 1);
    const edits = events.filter(e => e.type === 'tool' && e.id === 'fc-2');
    assert.equal(edits.length, 3);
    for (const { diff } of edits) {
      assert.equal(diff.added, 6);
      assert.equal(diff.removed, 2);
      assert.equal(diff.truncated, true);
      assert.ok(diff.text.length <= 20_000);
    }
    assert.equal(asked.length, 1);

    assert.ok(events.some(e => e.type === 'tool' && e.status === 'completed' && e.output === 'PASS'));
    assert.ok(events.some(e => e.type === 'reasoning' && e.text === 'analyzing'));
    assert.ok(events.some(e => e.type === 'text' && e.text === 'All green.'));
    assert.ok(events.some(e => e.type === 'usage' && e.usage.cacheReadTokens === 20));

    // Switch mode to 'auto' and verify persisted info.
    await route.setMode('dsh-c1', 'auto');
    assert.equal((await route.sessionInfo('dsh-c1')).mode, 'auto');
    route.dispose();
  } finally {
    await tmp.cleanup();
  }
});

test('resumes persisted thread cross-process via thread/resume and never silently creates a new thread on resume failure', async () => {
  const tmp = await makeTemp('orac-cx-resume-');
  try {
    const f1 = fakeCodexFactory();
    const route1 = createCodexCli({ directory: tmp.bindings, command: '/fake/codex', makeClient: f1.makeClient });
    await route1.bind({ sessionId: 'dsh-r1', workspace: tmp.workspace });
    await route1.run({
      sessionId: 'dsh-r1', workspace: tmp.workspace, model: 'gpt-6.2-sol', text: 'first', images: [],
      signal: new AbortController().signal,
    }, { emit: () => {}, approve: async () => false, ask: async () => ({}) });
    assert.ok(f1.calls.some(c => c[0] === 'thread/start'));
    route1.dispose();

    // Fresh instance resumes thr-1 without calling thread/start.
    const f2 = fakeCodexFactory();
    const route2 = createCodexCli({ directory: tmp.bindings, command: '/fake/codex', makeClient: f2.makeClient });
    await route2.run({
      sessionId: 'dsh-r1', workspace: tmp.workspace, model: 'gpt-6.2-sol', text: 'second', images: [],
      signal: new AbortController().signal,
    }, { emit: () => {}, approve: async () => false, ask: async () => ({}) });
    assert.ok(f2.calls.some(c => c[0] === 'thread/resume' && c[1].threadId === 'thr-1'));
    assert.equal(f2.calls.some(c => c[0] === 'thread/start'), false);
    route2.dispose();

    // Resume failure must throw cleanly and NEVER silently fall back to thread/start.
    const f3 = fakeCodexFactory({
      threadResume: async () => { throw new Error('no rollout found for thread thr-1'); },
    });
    const route3 = createCodexCli({ directory: tmp.bindings, command: '/fake/codex', makeClient: f3.makeClient });
    await assert.rejects(
      route3.run({
        sessionId: 'dsh-r1', workspace: tmp.workspace, model: 'gpt-6.2-sol', text: 'third', images: [],
        signal: new AbortController().signal,
      }, { emit: () => {}, approve: async () => false, ask: async () => ({}) }),
      /无法恢复原会话/,
    );
    assert.equal(f3.calls.some(c => c[0] === 'thread/start'), false, 'must never silently call thread/start on resume failure');
    route3.dispose();
  } finally {
    await tmp.cleanup();
  }
});

test('CodexAppServerClient speaks real JSON-RPC 2.0 NDJSON over stdio including server-to-client requests', async () => {
  const tmp = await makeTemp('orac-cx-rpc-');
  try {
    const fakeScript = path.join(tmp.root, 'fake-codex.mjs');
    await writeFile(fakeScript, `#!/usr/bin/env node
import readline from 'node:readline';
const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
const send = obj => process.stdout.write(JSON.stringify(obj) + '\\n');
rl.on('line', line => {
  const msg = JSON.parse(line);
  if (msg.method === 'initialize') {
    send({ jsonrpc: '2.0', id: msg.id, result: { ok: true } });
  } else if (msg.method === 'model/list') {
    send({ jsonrpc: '2.0', id: msg.id, result: { data: [{ id: 'gpt-6.2-sol', displayName: 'GPT-6.2 Sol', isDefault: true }] } });
  } else if (msg.method === 'ping_approval') {
    send({ jsonrpc: '2.0', id: 'srv-req-1', method: 'item/commandExecution/requestApproval', params: { itemId: 'c1', command: 'pwd' } });
    // Store caller id for echo when client responds
    globalThis._callerId = msg.id;
  } else if (msg.id === 'srv-req-1') {
    send({ jsonrpc: '2.0', method: 'item/agentMessage/delta', params: { itemId: 'm1', delta: 'dec=' + msg.result.decision } });
    send({ jsonrpc: '2.0', id: globalThis._callerId, result: { echoed: msg.result.decision } });
  }
});
`);
    await chmod(fakeScript, 0o755);

    const notifications = [];
    const client = new CodexAppServerClient({
      command: process.execPath,
      commandArgs: [fakeScript],
      cwd: tmp.workspace,
      onNotification: (method, params) => notifications.push([method, params]),
      onRequest: async (method, params) => {
        assert.equal(method, 'item/commandExecution/requestApproval');
        assert.equal(params.command, 'pwd');
        return { decision: 'accept' };
      },
    });
    await client.request('initialize', {});
    client.notify('initialized', {});
    const list = await client.request('model/list', { limit: 10 });
    assert.equal(list.data[0].id, 'gpt-6.2-sol');

    const res = await client.request('ping_approval', {});
    assert.deepEqual(res, { echoed: 'accept' });
    assert.equal(notifications.length, 1);
    assert.equal(notifications[0][1].delta, 'dec=accept');
    client.stop();
  } finally {
    await tmp.cleanup();
  }
});

test('pruneBindings cleans orphaned sessions while keeping catalog.json and registerCodexCli wires adapter + picker', async () => {
  const tmp = await makeTemp('orac-cx-reg-');
  try {
    const route = createCodexCli({ directory: tmp.bindings, command: '/fake/codex' });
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
    registerCodexCli(ctx, { codexCliCommand: '/nonexistent/codex' });
    assert.ok(adapters.has(CODEX_CLI));
    assert.ok(routes.has('/api/dsh-orac/codex-cli'));
    disposers.forEach(d => d());
  } finally {
    await tmp.cleanup();
  }
});

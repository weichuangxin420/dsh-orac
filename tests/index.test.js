import { test } from 'node:test';
import assert from 'node:assert/strict';
import { chmod, mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

import { apply } from '../host/index.js';

async function readFirstSseEvent(reader, decoder) {
  let buf = '';
  while (!buf.includes('\n\n')) {
    const { done, value } = await reader.read();
    if (done) break;
    buf += decoder.decode(value, { stream: true });
  }
  const block = buf.split('\n\n')[0];
  const dataLine = block.split('\n').find(line => line.startsWith('data: '));
  return dataLine ? JSON.parse(dataLine.slice(6)) : null;
}

test('host/index wires status, SSE live activity push, mode switching, custom ACP, and missing mcode safely', async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'orac-host-e2e-'));
  const workspace = path.join(root, 'workspace');
  await mkdir(workspace, { recursive: true });
  const fakeAgy = path.join(root, 'agy');
  const fakeClaude = path.join(root, 'claude');
  const fakeCodexCli = path.join(root, 'codex');
  const fakeCustom = path.join(root, 'claude-acp');
  await writeFile(fakeAgy, '#!/bin/sh\nexit 0\n');
  await writeFile(fakeClaude, '#!/bin/sh\nexit 0\n');
  await writeFile(fakeCodexCli, '#!/bin/sh\nexit 0\n');
  await writeFile(fakeCustom, '#!/bin/sh\nexit 0\n');
  await chmod(fakeAgy, 0o755);
  await chmod(fakeClaude, 0o755);
  await chmod(fakeCodexCli, 0o755);
  await chmod(fakeCustom, 0o755);

  const routes = new Map();
  const adapters = new Map();
  const disposers = [];
  const selections = [];
  const events = [];
  const events2 = [];
  const events3 = [];
  const makeAgent = (id, evList) => ({
    session: { id, header: { cwd: workspace }, snapshotEvents: () => evList },
    model: {
      select: s => {
        selections.push({ id, ...s });
        evList.push({ type: 'model/selection', data: s });
      },
    },
  });
  const agent = makeAgent('s1', events);
  const agent2 = makeAgent('s2', events2);
  const agent3 = makeAgent('s3', events3);
  const agentMap = new Map([['s1', agent], ['s2', agent2], ['s3', agent3]]);
  const optionalServices = {
    agents: { get: id => agentMap.get(id), list: () => [...agentMap.values()] },
    workspaceRegistry: { get: id => (id === 'w1' ? { path: workspace, sessionIds: ['s1', 's2', 's3'] } : undefined) },
    codexBridgeSessions: {
      profiles: () => [{ id: 'p1', alias: 'dev' }],
      info: async () => null,
      bind: async () => {},
      run: async () => {},
    },
  };
  const makeScope = (allowed = new Set()) => {
    const scope = {
      profileContext: { dir: root },
      logger: { warn: () => {}, info: () => {} },
      sessionPersistence: { list: async () => [], stat: async () => null },
      agentDefaultModel: { currentSelection: async () => ({ provider: 'deepseek-account', model: 'deepseek-chat' }) },
      llm: {
        registerAdapter: (names, adapter) => adapters.set(names[0], adapter),
        resolveCallConfig: async () => {},
        stream: async function* () {},
      },
      connection: {
        fetch: {
          register: route => {
            routes.set(route.path, route);
            return () => routes.delete(route.path);
          },
        },
      },
      tools: { register: () => () => {} },
      on: () => {},
      get: () => undefined,
      inject: (deps, cb) => cb(makeScope(new Set([...allowed, ...deps]))),
      effect: fn => {
        const dispose = fn();
        if (typeof dispose === 'function') disposers.push(dispose);
      },
    };
    for (const [key, value] of Object.entries(optionalServices)) {
      Object.defineProperty(scope, key, {
        get() {
          if (!allowed.has(key)) throw new Error(`cannot get property "${key}" without inject`);
          return value;
        },
      });
    }
    return scope;
  };
  const ctx = makeScope();

  try {
    apply(ctx, {
      command: '/nonexistent/mcode-missing',
      antigravityCommand: fakeAgy,
      claudeCodeCommand: fakeClaude,
      codexCliCommand: fakeCodexCli,
      syncOnStart: false,
      watchSessionStore: false,
      syncIntervalMinutes: 0,
      acpAgents: [{ id: 'claude-code', name: 'Claude Code', command: fakeCustom, args: [] }],
    });

    // 1. /api/dsh-orac/status reports all built-in agents + custom ACP.
    const statusRes = await routes.get('/api/dsh-orac/status').fetch(new Request('http://localhost/api/dsh-orac/status'));
    const status = await statusRes.json();
    assert.equal(status.ok, true);
    assert.equal(status.agents.minimax.available, false);
    assert.equal(status.agents.codex.available, true);
    assert.equal(status.agents.codex.connections, 1);
    assert.equal(status.agents.antigravity.available, true);
    assert.equal(status.agents.claudeCode.available, true);
    assert.equal(status.agents.codexCli.available, true);
    assert.equal(status.agents.custom.length, 1);
    assert.equal(status.agents.custom[0].id, 'claude-code');
    assert.equal(status.agents.custom[0].available, true);

    // 2. /api/dsh-orac/minimax returns missing cleanly without spawning when mcode is absent.
    const miniRes = await routes.get('/api/dsh-orac/minimax').fetch(new Request('http://localhost/api/dsh-orac/minimax'));
    const mini = await miniRes.json();
    assert.equal(mini.ok, true);
    assert.equal(mini.available, false);
    assert.equal(mini.error, 'missing');

    // 3. Bind Antigravity session, open SSE stream, switch mode -> SSE immediately pushes updated mode!
    const bindRes = await routes.get('/api/dsh-orac/antigravity').fetch(new Request('http://localhost/api/dsh-orac/antigravity', {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ sessionId: 's1', workspaceId: 'w1', model: 'agy-default' }),
    }));
    assert.equal(bindRes.status, 200);

    const ac = new AbortController();
    const sseRes = await routes.get('/api/dsh-orac/events').fetch(
      new Request('http://localhost/api/dsh-orac/events?sessionId=s1', { signal: ac.signal }),
    );
    assert.match(sseRes.headers.get('content-type'), /text\/event-stream/);
    const reader = sseRes.body.getReader();
    const decoder = new TextDecoder();

    const firstEvent = await readFirstSseEvent(reader, decoder);
    assert.equal(firstEvent.ok, true);
    assert.equal(firstEvent.meta.antigravity.mode, 'default');

    // Switch mode via POST /api/dsh-orac/session/mode -> triggers debounced SSE push!
    const modeRes = await routes.get('/api/dsh-orac/session/mode').fetch(new Request('http://localhost/api/dsh-orac/session/mode', {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ sessionId: 's1', mode: 'plan' }),
    }));
    assert.equal((await modeRes.json()).mode, 'plan');

    const secondEvent = await readFirstSseEvent(reader, decoder);
    assert.equal(secondEvent.meta.antigravity.mode, 'plan');

    // 4. POST /api/dsh-orac/session/model switches model within owning agent without mutating global default,
    //    and rejects cross-agent switches.
    const switchOk = await routes.get('/api/dsh-orac/session/model').fetch(new Request('http://localhost/api/dsh-orac/session/model', {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ sessionId: 's1', provider: 'antigravity-cli', model: 'gemini-4-neon', reasoningEffort: 'high' }),
    }));
    assert.equal(switchOk.status, 200);
    assert.deepEqual((await switchOk.json()).selected, {
      provider: 'antigravity-cli', model: 'gemini-4-neon', reasoningEffort: 'high',
    });
    assert.deepEqual(selections.at(-1), {
      id: 's1', provider: 'antigravity-cli', model: 'gemini-4-neon', reasoningEffort: 'high',
    });

    // 4b. Bind Claude Code CLI (s2) and Codex CLI (s3), switch modes & models within their own providers.
    const bindClaude = await routes.get('/api/dsh-orac/claude-code').fetch(new Request('http://localhost/api/dsh-orac/claude-code', {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ sessionId: 's2', workspaceId: 'w1', model: 'claude-default' }),
    }));
    assert.equal(bindClaude.status, 200);
    const modeClaude = await routes.get('/api/dsh-orac/session/mode').fetch(new Request('http://localhost/api/dsh-orac/session/mode', {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ sessionId: 's2', mode: 'accept-edits' }),
    }));
    assert.equal((await modeClaude.json()).mode, 'accept-edits');
    const switchClaude = await routes.get('/api/dsh-orac/session/model').fetch(new Request('http://localhost/api/dsh-orac/session/model', {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ sessionId: 's2', provider: 'claude-code-cli', model: 'claude-opus-4-6', reasoningEffort: 'high' }),
    }));
    assert.equal(switchClaude.status, 200);
    assert.equal(selections.at(-1).provider, 'claude-code-cli');

    const bindCodexCli = await routes.get('/api/dsh-orac/codex-cli').fetch(new Request('http://localhost/api/dsh-orac/codex-cli', {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ sessionId: 's3', workspaceId: 'w1', model: 'codex-cli-default' }),
    }));
    assert.equal(bindCodexCli.status, 200);
    const modeCodexCli = await routes.get('/api/dsh-orac/session/mode').fetch(new Request('http://localhost/api/dsh-orac/session/mode', {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ sessionId: 's3', mode: 'plan' }),
    }));
    assert.equal((await modeCodexCli.json()).mode, 'plan');
    const switchCodexCli = await routes.get('/api/dsh-orac/session/model').fetch(new Request('http://localhost/api/dsh-orac/session/model', {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ sessionId: 's3', provider: 'codex-cli', model: 'gpt-6.2-sol', reasoningEffort: 'high' }),
    }));
    assert.equal(switchCodexCli.status, 200);
    assert.equal(selections.at(-1).provider, 'codex-cli');
    const crossCodexCli = await routes.get('/api/dsh-orac/session/model').fetch(new Request('http://localhost/api/dsh-orac/session/model', {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ sessionId: 's3', provider: 'claude-code-cli', model: 'claude-default' }),
    }));
    assert.equal(crossCodexCli.status, 400);

    const crossAgent = await routes.get('/api/dsh-orac/session/model').fetch(new Request('http://localhost/api/dsh-orac/session/model', {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ sessionId: 's1', provider: 'codex-bridge', model: 'codex' }),
    }));
    assert.equal(crossAgent.status, 400);
    assert.match((await crossAgent.json()).error, /所属助手/);

    // 5. POST endpoints enforce Content-Type: application/json and body size limits.
    const badCtMode = await routes.get('/api/dsh-orac/session/mode').fetch(new Request('http://localhost/api/dsh-orac/session/mode', {
      method: 'POST', headers: { 'Content-Type': 'text/plain' },
      body: JSON.stringify({ sessionId: 's1', mode: 'auto' }),
    }));
    assert.equal(badCtMode.status, 400);
    assert.match((await badCtMode.json()).error, /Expected JSON/);

    const hugeImport = await routes.get('/api/dsh-orac/history/import').fetch(new Request('http://localhost/api/dsh-orac/history/import', {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ workspaceId: 'w1', agySessionId: 'term-1', title: 'x'.repeat(5000) }),
    }));
    assert.equal(hugeImport.status, 400);
    assert.match((await hugeImport.json()).error, /Request too large/);

    // 5. Plugin dispose closes active SSE streams cleanly (no resource leak on hot-reload).
    disposers.splice(0).forEach(fn => { try { fn(); } catch { /* ignore */ } });
    let drained;
    do { drained = await reader.read(); } while (!drained.done);
    assert.equal(drained.done, true);
    ac.abort();
  } finally {
    disposers.forEach(fn => { try { fn(); } catch { /* ignore */ } });
    await rm(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 20 });
  }
});

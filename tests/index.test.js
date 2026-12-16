import { test } from 'node:test';
import assert from 'node:assert/strict';
import { chmod, mkdir, mkdtemp, realpath, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

import { apply } from '../host/index.js';
import { createActivityStore } from '../host/activity.js';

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
  const usage = { status: 'SUCCESS', command: { name: 'usage', data: { groups: [
    { name: 'Gemini Models', buckets: [{ window: '5h', remaining_fraction: 0.82 }] },
  ] } } };
  await writeFile(fakeAgy, `#!/bin/sh
test "$1" = usage && test "$2" = --json || exit 2
echo '${JSON.stringify(usage)}'
`);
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
  let pushMeta;
  const aliases = new Map();
  const reads = [];
  const optionalServices = {
    agents: { get: id => agentMap.get(id), list: () => [...agentMap.values()] },
    workspaceRegistry: { get: id => (id === 'w1' ? { path: workspace, sessionIds: ['s1', 's2', 's3'] } : undefined) },
    codexBridgeSessions: {
      profiles: () => [{ id: 'p1', alias: 'dev' }],
      onMetaChange(fn) { pushMeta = fn; return () => { pushMeta = null; }; },
      info: async id => {
        reads.push(id);
        return aliases.has(id) ? { alias: aliases.get(id) } : null;
      },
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
  const priorClaudeDir = process.env.CLAUDE_CONFIG_DIR;
  process.env.CLAUDE_CONFIG_DIR = path.join(root, 'claude-data');
  try {
    apply(ctx, {
      command: '/nonexistent/mcode-missing',
      antigravityCommand: fakeAgy,
      claudeCodeCommand: fakeClaude,
      codexCliCommand: fakeCodexCli,
      opencodeCommand: path.join(root, 'missing-opencode'),
      syncOnStart: false,
      watchSessionStore: false,
      syncIntervalMinutes: 0,
      acpAgents: [{ id: 'claude-code', name: 'Claude Code', command: fakeCustom, args: [] }],
    });

    const canonical = await realpath(workspace);
    const project = path.join(process.env.CLAUDE_CONFIG_DIR, 'projects', canonical.replace(/[^a-zA-Z0-9]/gu, '-'));
    await mkdir(project, { recursive: true });
    await writeFile(path.join(project, 'orig.jsonl'), ['user', 'assistant'].map(type => JSON.stringify({
      type, sessionId: 'orig', cwd: canonical, message: { content: 'test ' + type },
    })).join('\n'));
    const saved = [], attached = [], importedEvents = [];
    ctx.sessionPersistence.list = async () => saved;
    ctx.sessionPersistence.create = async header => {
      saved.push({ header });
      return { async append(items) { importedEvents.push(...items); }, async flush() {}, async close() {} };
    };
    const registry = optionalServices.workspaceRegistry;
    const origWorkspace = registry.get('w1');
    registry.get = key => key === 'w1' ? { ...origWorkspace, sessionIds: [...origWorkspace.sessionIds, ...attached],
      async attachSession(id) { attached.push(id); } } : undefined;
    const listHistory = async () => (await routes.get('/api/dsh-orac/history').fetch(
      new Request('http://localhost/history?agent=claude-code&workspaceId=w1'))).json();
    const importHistory = async () => (await routes.get('/api/dsh-orac/history/import').fetch(new Request('http://localhost/history/import', {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ agent: 'claude-code', externalId: 'orig', workspaceId: 'w1' }),
    }))).json();
    assert.equal((await listHistory()).sessions[0].preview, 'test assistant');
    const imported = await importHistory();
    assert.equal(imported.ok, true, imported.error);
    assert.ok(importedEvents.some(event => event.type === 'user/message'));
    assert.ok(JSON.stringify(importedEvents).includes('claude-code-cli'));
    assert.equal((await listHistory()).sessions[0].imported, true);
    assert.equal((await importHistory()).sessionId, imported.sessionId);
    assert.equal(saved.length, 1);
    assert.deepEqual(attached, [imported.sessionId]);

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
    assert.equal(status.agents.opencode.available, false);
    assert.equal(status.agents.opencode.models, 0);
    const opencodeRes = await routes.get('/api/dsh-orac/opencode').fetch(new Request('http://localhost/api/dsh-orac/opencode'));
    const opencodeInfo = await opencodeRes.json();
    assert.equal(opencodeInfo.available, false);
    assert.deepEqual(opencodeInfo.models, []);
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

    const quotaRequest = (sessionId, automatic = false) => routes.get('/api/dsh-orac/quota/refresh').fetch(new Request('http://localhost/quota/refresh', {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ sessionId, provider: 'antigravity-cli', automatic }),
    }));
    assert.equal((await quotaRequest('s2')).status, 400);
    if (process.platform !== 'win32') {
      const compact = (await routes.get('/api/dsh-orac/events').fetch(
        new Request('http://localhost/events?sessionId=s1&v=2', { signal: AbortSignal.timeout(4000) }))).body.getReader();
      const first = await readFirstSseEvent(compact, decoder);
      assert.equal(first.meta.antigravity.quota, undefined);
      const direct = await (await quotaRequest('s1')).json();
      assert.equal(direct.ok && direct.refreshed, true);
      assert.equal(direct.activityEpoch, first.activityEpoch);
      assert.equal(direct.quota.groups[0].primary.remainingPercent, 82);
      const delta = await readFirstSseEvent(compact, decoder);
      assert.equal(delta.baseRevision, first.revision);
      assert.deepEqual(Object.keys(delta.meta), ['antigravity']);
      assert.equal(delta.meta.antigravity.mode, 'plan');
      assert.equal(delta.meta.antigravity.quota.groups[0].primary.remainingPercent, 82);
      assert.deepEqual(direct.quota, delta.meta.antigravity.quota);
      assert.deepEqual(await (await quotaRequest('s1', true)).json(), direct);
      assert.equal(delta.turns, undefined);
      await compact.cancel();
      const http = await routes.get('/api/dsh-orac/activity').fetch(new Request('http://localhost/activity?sessionId=s1&v=2'));
      assert.deepEqual((await http.json()).meta.antigravity.quota, delta.meta.antigravity.quota);
    }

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

    // V2 never resends the history or a large model catalog on quota changes.
    const stored = createActivityStore({ directory: path.join(root, 'dsh-orac', 'activity') });
    for (let i = 1; i <= 40; i++) {
      for (let j = 0; j < 20; j++) stored.recordTool('long', i, 'codex-bridge', {
        id: 't' + j, name: 'cmd', status: 'completed', output: 'x'.repeat(1024),
      });
      await stored.finishTurn('long', i);
    }
    const service = optionalServices.codexBridgeSessions;
    const savedInfo = service.info;
    let contextUsage = null;
    service.info = async id => id === 'long' ? {
      alias: 'long-host', availableModels: Array(500).fill('model-name'),
      contextUsage,
      rateLimits: { primary: { usedPercent: 76 } },
    } : savedInfo(id);
    let refreshId;
    service.refreshQuota = async id => { refreshId = id; pushMeta({ alias: 'long-host' }); return true; };
    const openStream = async () => (await routes.get('/api/dsh-orac/events').fetch(
      new Request('http://localhost/events?sessionId=long&v=2', { signal: AbortSignal.timeout(4000) }))).body.getReader();
    const initialReader = await openStream();
    const initial = await readFirstSseEvent(initialReader, decoder);
    assert.equal(Object.keys(initial.turns).length, 40);
    assert.equal(initial.turns[1].tools[0].hasDetails, true);
    assert.equal(initial.turns[1].tools[0].output, undefined);
    const details = await routes.get('/api/dsh-orac/activity/detail').fetch(
      new Request('http://localhost/activity/detail?sessionId=long&turn=1&toolId=t0'));
    assert.equal((await details.json()).tool.output.length, 1024);
    const refreshed = await routes.get('/api/dsh-orac/quota/refresh').fetch(new Request('http://localhost/quota/refresh', {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ sessionId: 'long', provider: 'codex-bridge' }),
    }));
    assert.equal((await refreshed.json()).refreshed, true);
    assert.equal(refreshId, 'long');
    const delta = await readFirstSseEvent(initialReader, decoder);
    assert.equal(delta.baseRevision, initial.revision);
    assert.equal(delta.meta.codex.rateLimits.primary.usedPercent, 76);
    assert.equal(delta.turns, undefined);
    assert.ok(Buffer.byteLength(JSON.stringify(delta)) < 2000);
    contextUsage = { usedTokens: 46_080, contextWindow: 128_000 };
    pushMeta({ sessionId: 'long', contextOnly: true });
    const update = await readFirstSseEvent(initialReader, decoder);
    assert.equal(update.baseRevision, delta.revision);
    assert.equal(update.quotaOnly, true);
    assert.deepEqual(update.meta.codex.contextUsage, contextUsage);
    assert.equal(update.meta.codex.availableModels, undefined);
    assert.equal(update.turns, undefined);
    await initialReader.cancel();
    const reconnected = await openStream();
    assert.equal(Object.keys((await readFirstSseEvent(reconnected, decoder)).turns).length, 40);
    await reconnected.cancel();
    service.info = savedInfo;

    // 5. Plugin dispose closes active SSE streams cleanly (no resource leak on hot-reload).
    aliases.set('a', 'dev');
    aliases.set('b', 'dev');
    aliases.set('c', 'other');
    for (const id of aliases.keys()) {
      const stream = await routes.get('/api/dsh-orac/events').fetch(
        new Request('http://localhost/api/dsh-orac/events?sessionId=' + id, { signal: ac.signal }));
      await readFirstSseEvent(stream.body.getReader(), new TextDecoder());
    }
    reads.length = 0;
    pushMeta({ alias: 'dev', sessionId: 'a' });
    await new Promise(resolve => setTimeout(resolve, 110));
    assert.deepEqual(reads.filter(id => aliases.has(id)).sort(), ['a', 'b']);

    // A failed initial binding lookup must not permanently filter this host.
    const originalInfo = optionalServices.codexBridgeSessions.info;
    let attempt = 0;
    const slow = Promise.withResolvers();
    const started = Promise.withResolvers();
    optionalServices.codexBridgeSessions.info = async id => {
      if (id !== 'recovering') return originalInfo(id);
      const n = ++attempt;
      if (n === 1) throw new Error('temporary read failure');
      if (n === 2) { started.resolve(); await slow.promise; }
      return { alias: 'dev', model: 'model-' + n };
    };
    const recovering = await routes.get('/api/dsh-orac/events').fetch(
      new Request('http://localhost/api/dsh-orac/events?sessionId=recovering', { signal: ac.signal }));
    const streamReader = recovering.body.getReader();
    const timeout = setTimeout(() => { slow.resolve(); ac.abort(); }, 3000);
    try {
      const first = await readFirstSseEvent(streamReader, decoder);
      assert.equal(first.meta.codex, null);
      pushMeta({ alias: 'dev' });
      await Promise.race([started.promise, new Promise(resolve => ac.signal.addEventListener('abort', resolve, { once: true }))]);
      assert.equal(attempt, 2);
      pushMeta({ alias: 'dev' });
      const newer = await readFirstSseEvent(streamReader, decoder);
      assert.equal(newer.meta.codex.model, 'model-3');
      slow.resolve();
      pushMeta({ alias: 'dev' });
      const final = await readFirstSseEvent(streamReader, decoder);
      assert.equal(final.meta.codex.model, 'model-4');
      assert.equal(newer.activityEpoch, final.activityEpoch);
      assert.ok(first.revision < newer.revision && newer.revision < final.revision);
    } finally {
      clearTimeout(timeout);
      slow.resolve();
      await streamReader.cancel();
    }
    disposers.splice(0).forEach(fn => { try { fn(); } catch { /* ignore */ } });
    assert.equal(pushMeta, null);
    let drained;
    do { drained = await reader.read(); } while (!drained.done);
    assert.equal(drained.done, true);
    ac.abort();
  } finally {
    if (priorClaudeDir === undefined) delete process.env.CLAUDE_CONFIG_DIR;
    else process.env.CLAUDE_CONFIG_DIR = priorClaudeDir;
    disposers.forEach(fn => { try { fn(); } catch { /* ignore */ } });
    await rm(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 20 });
  }
});

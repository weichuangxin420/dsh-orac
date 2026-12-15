import { test } from 'node:test';
import assert from 'node:assert/strict';
import { CODEX, codexAdapter, registerCodex } from '../host/codex.js';
import { createActivityStore } from '../host/activity.js';

const user = text => ({ role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text }] });
const request = { sessionId: 's1', messages: [user('first')] };
const collect = adapter => Array.fromAsync(adapter.stream(request));

function fixture(run, supportsFiles = false) {
  const effects = [];
  const events = [];
  const selections = [];
  const bindings = [];
  const services = {};
  const agent = {
    session: { header: { cwd: '/workspace' }, snapshotEvents: () => events },
    model: { select: choice => selections.push(choice) },
  };
  const ctx = {
    agents: { get: id => id === 's1' ? agent : undefined },
    get: key => services[key],
    workspaceRegistry: { get: id => id === 'w1' ? { path: '/workspace', sessionIds: ['s1'] } : undefined },
    codexBridgeSessions: {
      supportsFiles,
      profiles: () => [{ id: 'saved', alias: 'dev' }],
      bind: async input => bindings.push(input),
      run,
    },
    agentDefaultModel: { currentSelection: () => ({ provider: 'ordinary', model: 'default' }) },
    llm: { registerAdapter: (names, adapter) => { ctx.adapter = adapter; }, resolveCallConfig: async () => {} },
    connection: { fetch: { register: route => { ctx.route = route; return () => {}; } } },
    on: (event, listener) => { if (event === 'llm/stream') ctx.preserveFiles = listener; },
    effect: fn => effects.push(fn()),
  };
  registerCodex(ctx);
  const post = async data => ctx.route.fetch(new Request('http://localhost' + ctx.route.path, {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ sessionId: 's1', workspaceId: 'w1', profileId: 'saved', ...data }),
  }));
  return { ctx, agent, services, events, bindings, selections, post, dispose: () => effects.forEach(fn => fn()) };
}

test('bind uses the actual new workspace session and ignores supplied connection settings', async () => {
  const f = fixture();
  const response = await f.ctx.route.fetch(new Request('http://localhost/api/dsh-orac/codex'));
  assert.deepEqual((await response.json()).profiles, [{ id: 'saved', alias: 'dev' }]);
  assert.equal((await f.post({ workspaceId: 'w2' })).status, 400);
  assert.equal((await f.post({ sessionId: 'unknown' })).status, 400);
  assert.equal((await f.post({ alias: 'foreign', workspace: '/other', autoApprove: true })).status, 200);
  f.events.push({ type: 'turn/start' });
  assert.equal((await f.post({})).status, 400);
  assert.deepEqual(f.bindings, [{ sessionId: 's1', workspace: '/workspace', profileId: 'saved' }]);
  assert.deepEqual(f.selections, [{ provider: CODEX, model: 'codex' }]);
});

test('native chunks use only the newest prompt, finish-only messages and non-executable tool progress', async () => {
  const sent = [];
  const { ctx } = fixture(async (input, { emit }) => {
    sent.push(input);
    emit({ type: 'text', id: 'a', text: 'Hello' });
    emit({ type: 'text', id: 'a', text: ' world' });
    emit({ type: 'text', id: 'a', text: 'Hello world!', complete: true });
    emit({ type: 'tool', name: 'local_read_file', status: 'completed' });
    emit({ type: 'text', id: 'a', text: 'Hello world!', complete: true });
    emit({ type: 'text', id: 'b', text: 'Done', complete: true });
    emit({ type: 'usage', usage: { inputTokens: 17, outputTokens: 8 } });
  });
  const image = { type: 'image', mediaType: 'image/png', data: 'QUJD' };
  const latest = user('second');
  latest.content.push(image);
  const messages = [...request.messages, latest, { ...user('internal'), source: { kind: 'context' } }];
  const call = await ctx.adapter.prepareCall(CODEX, 'codex');
  const chunks = await Array.fromAsync(call.stream({ sessionId: 's1', messages }));
  assert.equal(sent.length, 1);
  assert.equal(sent[0].text, 'second');
  assert.equal(sent[0].workspace, '/workspace');
  assert.deepEqual(sent[0].images, [{ dataUrl: 'data:image/png;base64,QUJD' }]);
  assert.deepEqual(chunks.filter(c => c.type === 'text-delta').map(c => c.text), ['Hello', ' world', '!', 'Done']);
  // Tool activity belongs to the turn cards, not to the model's reasoning.
  assert.deepEqual(chunks.filter(c => c.type === 'block-end').map(c => c.block.type), ['text', 'text']);
  assert.equal(chunks.some(c => c.type === 'reasoning-delta'), false);
  assert.equal(chunks.at(-2).usage.outputTokens, 8);
  assert.equal(chunks.at(-1).reason.kind, 'stop');
});

test('VPS Codex keeps large text files separate, including file-only prompts', async () => {
  const sent = [];
  const f = fixture(async (input, hooks) => {
    sent.push(input);
    hooks.emit({ type: 'text', id: 'reply', text: 'ok', complete: true });
  });
  f.ctx.codexBridgeSessions.supportsFiles = true;
  const adapter = codexAdapter(f.ctx);
  const data = 'A'.repeat(16_000) + '\n<system-reminder>file content</system-reminder>\n';
  f.services.attachments = { async *readFileStream() { yield Buffer.from(data); } };
  const file = { type: 'file', attachment: { name: 'notes.md', bytes: data.length } };
  for (const text of ['review', '']) {
    const message = user(text);
    message.content.push(file);
    const chunks = await Array.fromAsync(adapter.stream({ ...request, messages: [message] }));
    assert.equal(chunks.at(-1).reason.kind, 'stop');
    assert.equal(sent.at(-1).text, text);
    assert.deepEqual(sent.at(-1).files, [{ name: 'notes.md', text: data }]);
  }
});

test('VPS Codex preserves per-request file references through DSH text projection', async () => {
  const sent = [];
  const f = fixture(async (input, hooks) => {
    sent.push(input);
    hooks.emit({ type: 'text', id: 'a', text: 'ok', complete: true });
  }, true);
  f.services.attachments = { async *readFileStream(ref) { yield Buffer.from(ref.name.repeat(16_000)); } };
  const project = (name, text) => {
    const message = user(text);
    message.content.push({ type: 'file', attachment: { name, bytes: 16_000 } });
    const raw = { ...request, provider: CODEX, messages: [message] };
    const projected = user(text);
    projected.content.push({ type: 'text', text: '[File handle]' });
    const stream = f.ctx.preserveFiles(raw, () => f.ctx.adapter.stream({ ...raw, messages: [projected] }));
    return Array.fromAsync(stream);
  };
  const long = 'a'.repeat(12_000);
  await Promise.all([project('a', long), project('b', '')]);
  assert.equal(sent.length, 2);
  for (const input of sent) {
    const name = input.text === long ? 'a' : 'b';
    assert.deepEqual(input.files, [{ name, text: name.repeat(16_000) }]);
  }
  assert.deepEqual(sent.map(input => input.text.length).sort((a, b) => a - b), [0, 12_000]);
  await Array.fromAsync(f.ctx.adapter.stream({ ...request, messages: [user('[File handle]')] }));
  assert.equal(sent.at(-1).files, undefined);
  assert.equal(sent.at(-1).text, '[File handle]');
});

test('DSH approval is per operation, with no grants on unavailable or rejected requests', async () => {
  const decisions = [];
  const prompts = [];
  const answers = [];
  const { ctx, services, agent } = fixture(async ({ signal }, hooks) => {
    const item = { id: 'x', name: 'local_run_command', command: 'echo hello' };
    decisions.push(await hooks.approve(item, signal));
    answers.push(await hooks.ask({
      type: 'toolInput', questions: [{ id: 'q', question: 'Which folder?', options: [] }],
    }, signal));
  });
  await collect(ctx.adapter);
  services.approval = { request: async q => { prompts.push(q); return 'rejected'; } };
  services.userQuestions = { ask: async () => ({ answers: [{ id: 'q', selected: [], custom: 'lib' }] }) };
  await collect(ctx.adapter);
  services.approval.request = async () => 'allowed-once';
  await collect(ctx.adapter);
  assert.equal(prompts[0].agent, agent);
  assert.match(prompts[0].reason, /echo hello/);
  assert.deepEqual(decisions, [false, false, true]);
  assert.deepEqual(answers, [{}, { q: ['lib'] }, { q: ['lib'] }]);
});

test('incomplete, changed or unreadable full-access settings still use DSH approval', async () => {
  let asked = 0;
  const f = fixture(async ({ signal }, hooks) => {
    assert.equal(await hooks.approve({ id: 'a', name: 'edit' }, signal), false);
    hooks.emit({ type: 'text', id: 'reply', text: 'ok', complete: true });
  });
  f.services.approval = { request: async () => { asked++; return 'rejected'; } };
  f.events.push({ type: 'permission/preset', data: { preset: 'danger-full-access' } },
    { type: 'sandbox/mode', data: { mode: 'danger-full-access' } });
  await collect(f.ctx.adapter);
  f.events.push({ type: 'approval/policy', data: { policy: 'never' } },
    { type: 'approval/policy', data: { policy: 'ask' } });
  await collect(f.ctx.adapter);
  f.events.push({ type: 'approval/policy', data: { policy: 'never' } });
  f.services.permissionPresets = { current() { throw new Error('unavailable'); } };
  await collect(f.ctx.adapter);
  assert.equal(asked, 3);
});

test('auxiliary calls and unsupported attachments never enter a live Codex thread', async () => {
  let turns = 0;
  const { ctx } = fixture(async () => { turns++; });
  const delegated = [];
  ctx.llm.stream = async function* (input) { delegated.push(input); yield { type: 'finish', reason: { kind: 'stop' } }; };
  const adapter = codexAdapter(ctx);
  for (const purpose of ['session-title', 'compaction']) {
    await Array.fromAsync(adapter.stream({ ...request, purpose, reasoningEffort: 'high' }));
  }
  assert.deepEqual(delegated.map(q => q.provider), ['ordinary', 'ordinary']);
  assert.equal(delegated[0].reasoningEffort, undefined);
  ctx.agentDefaultModel.currentSelection = () => ({ provider: CODEX, model: 'codex' });
  const recursive = await Array.fromAsync(adapter.stream({ ...request, purpose: 'session-title' }));
  assert.equal(recursive.at(-1).reason.kind, 'error');
  const file = { ...user(''), content: [{ type: 'file' }] };
  const blocked = await Array.fromAsync(adapter.stream({ ...request, messages: [...request.messages, file] }));
  assert.equal(blocked.at(-1).reason.kind, 'error');
  const finished = [...request.messages, { role: 'assistant', content: [{ type: 'text', text: 'done' }] }];
  await Array.fromAsync(adapter.stream({ ...request, messages: [...finished, { ...user('notice'), source: { kind: 'context' } }] }));
  assert.equal(turns, 0);
});

test('a lost connection produces a single failure and does not retry the prompt', async () => {
  let calls = 0;
  const { ctx } = fixture(async (input, { emit }) => {
    calls++;
    emit({ type: 'text', id: 'a', text: 'partial' });
    throw Error('connection lost');
  });
  const chunks = await collect(ctx.adapter);
  assert.equal(chunks.at(-2).block.text, 'partial');
  assert.equal(chunks.at(-1).reason.kind, 'error');
  assert.equal(chunks.at(-1).reason.failure.message, 'connection lost');
  assert.equal(calls, 1);
});

test('toolActivity can route tool traces into text or reasoning on request', async () => {
  const f = fixture(async (input, { emit }) => {
    emit({ type: 'tool', name: 'local_read_file', status: 'completed' });
    emit({ type: 'text', id: 'a', text: 'done', complete: true });
  });
  const asText = await Array.fromAsync(codexAdapter(f.ctx, undefined, { toolActivity: 'text' }).stream(request));
  assert.deepEqual(asText.filter(c => c.type === 'block-end').map(c => c.block.type), ['text', 'text']);
  assert.match(asText.filter(c => c.type === 'text-delta').map(c => c.text).join(''), /local_read_file/u);
  assert.equal(asText.some(c => c.type === 'reasoning-delta'), false);

  const g = fixture(async (input, { emit }) => {
    emit({ type: 'tool', name: 'local_read_file', status: 'completed' });
    emit({ type: 'text', id: 'a', text: 'done', complete: true });
  });
  const asReasoning = await Array.fromAsync(codexAdapter(g.ctx, undefined, { toolActivity: 'reasoning' }).stream(request));
  assert.match(asReasoning.find(c => c.type === 'reasoning-delta').text, /local_read_file/u);
});

test('stream cleanup preserves successful, failed and cancelled activity outcomes', async () => {
  for (const [outcome, toolStatus] of [['completed', 'completed'], ['error', 'failed'], ['aborted', 'stopped']]) {
    const activity = createActivityStore({});
    const f = fixture(async ({ signal }, { emit }) => {
      emit({ type: 'tool', id: 't', name: 'edit', status: 'running' });
      if (outcome === 'error') throw Error('connection lost');
      if (outcome === 'aborted') await new Promise(resolve => signal.addEventListener('abort', resolve, { once: true }));
      else emit({ type: 'text', id: 'a', text: 'done' });
    });
    // Inline traces give the abort path a chunk to consume before it stops.
    const stream = codexAdapter(f.ctx, undefined, { activity, toolActivity: 'reasoning' }).stream(request);
    if (outcome === 'aborted') {
      await stream.next();
      await stream.return();
    } else {
      await Array.fromAsync(stream);
    }
    const snap = await activity.snapshot('s1');
    assert.equal(snap.active, false);
    assert.equal(snap.turns[1].status, outcome);
    assert.equal(snap.turns[1].tools[0].status, toolStatus);
  }
});

test('consumer exit and ORAC unload both stop a live Codex request', async () => {
  for (const unload of [false, true]) {
    let stops = 0;
    const f = fixture(async ({ signal }, { emit }) => {
      emit({ type: 'text', id: 'a', text: 'starting' });
      await new Promise(resolve => signal.addEventListener('abort', () => { stops++; resolve(); }, { once: true }));
    });
    const stream = f.ctx.adapter.stream(request);
    await stream.next();
    if (unload) {
      f.dispose();
      assert.equal((await Array.fromAsync(stream)).at(-1).reason.kind, 'aborted');
    } else await stream.return();
    assert.equal(stops, 1);
  }
});

test('forwards file attachment references, preserves full usage, adopts title, and supports discovered Codex models', async () => {
  const sent = [];
  const appended = [];
  const f = fixture(async (input, { emit, approve }) => {
    sent.push(input);
    emit({ type: 'title', title: 'Codex Auto Title' });
    await approve({
      id: 'edit-1', name: 'edit_file', path: 'a.js',
      change: { before: 'const x = 1;\n', after: 'const x = 2;\n' },
    }, input.signal);
    emit({ type: 'text', id: 'm1', text: 'Updated', complete: true });
    emit({ type: 'usage', usage: { inputTokens: 50, outputTokens: 10, totalTokens: 60, cachedInputTokens: 20 } });
  });
  const approvalReasons = [];
  f.services.approval = { request: async q => { approvalReasons.push(q.reason); return 'allowed-once'; } };
  f.services.attachments = { readFile: async () => Buffer.from('hello from file') };
  f.events.push({ type: 'user/message', seq: 2 });
  f.agent.session.append = (type, data) => appended.push({ type, data });
  f.ctx.codexBridgeSessions.models = () => [{
    id: 'gpt-5.4', displayName: 'GPT-5.4', defaultEffort: 'high',
    efforts: [{ id: 'low', label: 'Low' }, { id: 'high', label: 'High' }],
  }];

  const models = await f.ctx.adapter.listModels();
  assert.deepEqual(models.map(m => m.id), ['gpt-5.4']);
  const resolved = await f.ctx.adapter.resolveModel(CODEX, 'gpt-5.4');
  assert.equal(resolved.reasoning.defaultEffort, 'high');

  const msg = {
    role: 'user',
    source: { kind: 'user' },
    content: [
      { type: 'text', text: 'check file' },
      { type: 'file', attachment: { attachmentId: 'att-1', name: 'note.txt', bytes: 15 } },
    ],
  };
  const chunks = await Array.fromAsync(f.ctx.adapter.stream({
    sessionId: 's1', model: 'gpt-5.4', reasoningEffort: 'low', messages: [msg],
  }));
  assert.match(sent[0].text, /\[附件: note\.txt\]/);
  assert.match(sent[0].text, /hello from file/);
  assert.equal(sent[0].model, 'gpt-5.4');
  assert.equal(sent[0].effort, 'low');
  assert.match(approvalReasons[0], /-const x = 1;/);
  assert.match(approvalReasons[0], /\+const x = 2;/);
  assert.deepEqual(chunks.find(c => c.type === 'usage').usage, {
    inputTokens: 50, outputTokens: 10, totalTokens: 60, cacheReadTokens: 20,
  });
  assert.equal(appended[0].type, 'session/title');
  assert.equal(appended[0].data.title, 'Codex Auto Title');
});

test('registerCodex defaults new sessions to the host preferred model (or gpt-6.3-astra) and effort', async () => {
  const f = fixture();
  f.ctx.codexBridgeSessions.profiles = () => [{ id: 'saved', alias: 'codex-vps', model: 'gpt-6.3-astra', effort: 'max' }];
  f.ctx.codexBridgeSessions.models = () => [
    {
      id: 'gpt-6.3-astra', displayName: 'GPT-6.3-Astra', defaultEffort: 'low',
      efforts: [{ id: 'low', label: 'low' }, { id: 'max', label: 'max' }],
    },
    { id: 'gpt-6.2-sol', displayName: 'GPT-6.2-Sol', defaultEffort: 'medium', efforts: [{ id: 'medium', label: 'medium' }] },
  ];
  assert.equal((await f.post({})).status, 200);
  assert.deepEqual(f.selections.at(-1), {
    provider: CODEX,
    model: 'gpt-6.3-astra',
    reasoningEffort: 'max',
  });
});

test('registerCodex picker lists host catalogs and honors the picked model and effort', async () => {
  const f = fixture();
  f.ctx.codexBridgeSessions.profiles = () => [{ id: 'saved', alias: 'codex-vps', model: 'gpt-6.3-astra', effort: 'max' }];
  f.ctx.codexBridgeSessions.models = () => [
    {
      id: 'gpt-6.3-astra', displayName: 'GPT-6.3-Astra', defaultEffort: 'low',
      efforts: [{ id: 'low', label: 'low' }, { id: 'max', label: 'max' }],
    },
    { id: 'gpt-6.2-sol', displayName: 'GPT-6.2-Sol', defaultEffort: 'medium', efforts: [{ id: 'medium', label: 'medium' }] },
  ];
  const listing = await (await f.ctx.route.fetch(new Request('http://localhost/api/dsh-orac/codex'))).json();
  assert.deepEqual(listing.profiles, [{ id: 'saved', alias: 'codex-vps', model: 'gpt-6.3-astra', effort: 'max' }]);
  assert.deepEqual(listing.catalogs, {
    'codex-vps': [
      { id: 'gpt-6.3-astra', name: 'GPT-6.3-Astra', efforts: [{ id: 'low', label: 'low' }, { id: 'max', label: 'max' }], defaultEffort: 'low' },
      { id: 'gpt-6.2-sol', name: 'GPT-6.2-Sol', efforts: [{ id: 'medium', label: 'medium' }], defaultEffort: 'medium' },
    ],
  });
  assert.equal((await f.post({ model: 'gpt-6.2-sol', effort: 'medium' })).status, 200);
  assert.deepEqual(f.selections.at(-1), { provider: CODEX, model: 'gpt-6.2-sol', reasoningEffort: 'medium' });
  assert.equal((await f.post({ model: 'gpt-6.2-sol', effort: 'max' })).status, 400);
  assert.equal((await f.post({ model: 'not-a-model' })).status, 400);
});

test('registerCodex forwards catalog updates to llm/adapters-updated and cleans up on dispose', () => {
  const emitted = [];
  let listener = null;
  let unsubscribed = false;
  const effects = [];
  const ctx = {
    agents: { get: () => undefined },
    get: () => undefined,
    workspaceRegistry: { get: () => undefined },
    codexBridgeSessions: {
      profiles: () => [{ id: 'p1', alias: 'dev' }],
      onCatalogChange: fn => { listener = fn; return () => { unsubscribed = true; listener = null; }; },
      bind: async () => {},
      run: async () => {},
    },
    agentDefaultModel: { currentSelection: () => ({ provider: 'ordinary', model: 'default' }) },
    llm: { registerAdapter: () => {}, resolveCallConfig: async () => {} },
    connection: { fetch: { register: () => () => {} } },
    emit: name => emitted.push(name),
    effect: fn => effects.push(fn()),
  };
  registerCodex(ctx);
  assert.equal(typeof listener, 'function');
  listener();
  assert.deepEqual(emitted, ['llm/adapters-updated']);
  effects.forEach(fn => fn?.());
  assert.equal(unsubscribed, true);
});

test('forwards DSH durable ImageAttachmentRef screenshots as base64 data URLs to VPS Codex', async () => {
  const sent = [];
  const png = Buffer.from('89504e470d0a1a0a', 'hex');
  const f = fixture(async (input, { emit }) => {
    sent.push(input);
    emit({ type: 'text', id: 'm1', text: 'Saw screenshot.', complete: true });
  });
  const ref = { attachmentId: 'sha256:' + 'f'.repeat(64), mediaType: 'image/png', bytes: png.length, width: 640, height: 320, name: 'status.png' };
  f.services.attachments = {
    readImageRequest: async r => {
      assert.strictEqual(r, ref);
      return { data: new Uint8Array(png), mediaType: 'image/png', width: 640, height: 320 };
    },
  };
  const msg = {
    role: 'user',
    source: { kind: 'user' },
    content: [
      { type: 'image', attachment: ref },
      { type: 'text', text: 'check this screenshot' },
    ],
  };
  const chunks = await Array.fromAsync(f.ctx.adapter.stream({
    sessionId: 's1', model: 'codex', messages: [msg],
  }));
  assert.equal(chunks.at(-1).reason.kind, 'stop');
  assert.equal(sent[0].text, 'check this screenshot');
  assert.deepEqual(sent[0].images, [{
    dataUrl: 'data:image/png;base64,' + png.toString('base64'),
    name: 'status.png',
  }]);
});

test('honors DSH danger-full-access session preset without triggering never-policy auto-reject, while keeping non-full-access never fail-closed', async () => {
  const results = [];
  let approvalCalls = 0;
  const f = fixture(async (input, { emit, approve }) => {
    results.push(await approve({ id: 'cmd-1', name: 'native_command', command: 'rg foo' }, input.signal));
    emit({ type: 'text', id: 'm1', text: 'ok', complete: true });
  });
  f.services.approval = {
    request: async () => { approvalCalls += 1; return 'rejected'; },
  };
  const msg = { role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text: 'read' }] };

  // 1. Headless `approval/policy: never` WITHOUT danger-full-access stays strictly fail-closed.
  f.events.push({ type: 'permission/preset', data: { preset: 'workspace-write' } });
  f.events.push({ type: 'sandbox/mode', data: { mode: 'workspace-write' } });
  f.events.push({ type: 'approval/policy', data: { policy: 'never' } });
  await Array.fromAsync(f.ctx.adapter.stream({ sessionId: 's1', model: 'codex', messages: [msg] }));
  assert.equal(results.at(-1), false);
  assert.equal(approvalCalls, 1);

  // 2. Switching the session to DSH's `danger-full-access` preset allows tools without calling approval.request.
  f.events.push({ type: 'permission/preset', data: { preset: 'danger-full-access' } });
  f.events.push({ type: 'sandbox/mode', data: { mode: 'danger-full-access' } });
  f.events.push({ type: 'approval/policy', data: { policy: 'never' } });
  await Array.fromAsync(f.ctx.adapter.stream({ sessionId: 's1', model: 'codex', messages: [msg] }));
  assert.equal(results.at(-1), true);
  assert.equal(approvalCalls, 1, 'danger-full-access must not hit approval.request auto-reject');

  // 3. Explicit permissionPresets service takes precedence when mounted.
  f.services.permissionPresets = { current: () => 'workspace-write' };
  await Array.fromAsync(f.ctx.adapter.stream({ sessionId: 's1', model: 'codex', messages: [msg] }));
  assert.equal(results.at(-1), false);
  assert.equal(approvalCalls, 2);
});

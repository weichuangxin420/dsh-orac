import assert from 'node:assert/strict';
import test from 'node:test';

import { PROVIDER, createAdapter, friendlyFailure } from '../host/adapter.js';

function fakeAcp(handlers = {}) {
  let created = 0;
  const acp = {
    calls: [],
    generation: 1,
    resumptions: 0,
    initialize: async () => ({ agentInfo: { name: 'minimax-code' } }),
    listSessions: async () => ({ sessions: [] }),
    newSession: async (params) => {
      created += 1;
      return {
        sessionId: 'mvs_' + String(created),
        cwd: params.cwd,
        models: {
          currentModelId: 'minimax/MiniMax-M3.1-Flash',
          availableModels: [
            {
              modelId: 'minimax/MiniMax-M4',
              name: 'M4',
              description: 'MiniMax · efforts: low/medium/high/xhigh/max',
              _meta: {
                'minimax-code/model': {
                  contextLimit: 400000,
                  thinking: { defaultEffort: 'max', effortOptions: ['low', 'medium', 'high', 'xhigh', 'max'] },
                },
              },
            },
            { modelId: 'minimax/MiniMax-M3.1-Flash', name: 'M3.1-Flash', _meta: {} },
          ],
        },
      };
    },
    resumeSession: async () => {
      acp.resumptions += 1;
      if (handlers.resume === false) throw new Error('not stored');
      return { sessionId: 'mvs_1' };
    },
    closeSession: async () => ({}),
    setModel: async (...args) => { handlers.setModel?.(...args); return {}; },
    setConfigOption: async (...args) => { handlers.setConfigOption?.(...args); return {}; },
    cancel: (...args) => { handlers.cancel?.(...args); },
    prompt: async (params) => handlers.prompt(params),
    stop: () => {},
  };
  return acp;
}

function fakeStore() {
  const mirrors = {};
  return {
    mirrors,
    mirrorOf: (id) => mirrors[id],
    remember: (id, record) => { mirrors[id] = record; },
    forget: (id) => { delete mirrors[id]; },
    catalog: null,
    save: () => {},
  };
}

const request = (overrides = {}) => ({
  provider: PROVIDER,
  model: 'minimax/MiniMax-M3.1-Flash',
  sessionId: 'dsh-1',
  messages: [{ role: 'user', content: [{ type: 'text', text: 'hi' }] }],
  ...overrides,
});

async function collect(iterable) {
  const chunks = [];
  for await (const chunk of iterable) chunks.push(chunk);
  return chunks;
}

test('listModels advertises the CLI catalog with reasoning efforts', async () => {
  const adapter = createAdapter({ acp: fakeAcp(), store: fakeStore() });
  const models = await adapter.listModels(PROVIDER);
  assert.deepEqual(models.map((model) => model.id), ['minimax/MiniMax-M4', 'minimax/MiniMax-M3.1-Flash']);
  const resolved = await adapter.resolveModel(PROVIDER, 'minimax/MiniMax-M4');
  assert.deepEqual(resolved.reasoning.efforts.map((effort) => effort.id), ['low', 'medium', 'high', 'xhigh', 'max']);
  assert.equal(resolved.reasoning.defaultEffort, 'max');
  assert.equal(resolved.context.contextWindow, 400000);
});

test('defaultModelId follows the account default reported by a fresh session', async () => {
  const adapter = createAdapter({ acp: fakeAcp(), store: fakeStore() });
  assert.equal(await adapter.defaultModelId(), 'minimax/MiniMax-M3.1-Flash');
});

test('stream maps thoughts and text onto harness chunks, keeping tools out of them', async () => {
  const acp = fakeAcp({
    prompt: async ({ onUpdate }) => {
      onUpdate({ sessionUpdate: 'agent_thought_chunk', content: { text: 'thinking' } });
      onUpdate({ sessionUpdate: 'tool_call', toolCallId: 'c1', name: 'run_code', title: 'ls' });
      onUpdate({ sessionUpdate: 'tool_call_update', toolCallId: 'c1', status: 'completed' });
      onUpdate({ sessionUpdate: 'agent_message_chunk', content: { text: 'hello' } });
      onUpdate({ sessionUpdate: 'agent_message_chunk', content: { text: ' world' } });
      return { stopReason: 'end_turn', usage: { inputTokens: 10, outputTokens: 3, totalTokens: 13 } };
    },
  });
  const adapter = createAdapter({ acp, store: fakeStore() });
  const chunks = await collect(adapter.stream(request()));

  const blocks = chunks.filter((chunk) => chunk.type === 'block-end').map((chunk) => chunk.block.type);
  assert.deepEqual(blocks, ['reasoning', 'text']);
  const text = chunks.filter((chunk) => chunk.type === 'text-delta').map((chunk) => chunk.text).join('');
  assert.equal(text, 'hello world');
  const reasoning = chunks.filter((chunk) => chunk.type === 'reasoning-delta').map((chunk) => chunk.text).join('');
  assert.equal(reasoning, 'thinking');
  assert.equal(text.includes('run_code'), false, 'tool activity stays out of the answer too');
  const usage = chunks.find((chunk) => chunk.type === 'usage');
  assert.deepEqual(usage.usage, { inputTokens: 10, outputTokens: 3, totalTokens: 13 });
  assert.deepEqual(chunks.at(-1), { type: 'finish', reason: { kind: 'stop' } });
});

test('toolActivity text keeps tool traces in the answer, reasoning restores the old fold', async () => {
  const run = async (toolActivity) => {
    const acp = fakeAcp({
      prompt: async ({ onUpdate }) => {
        onUpdate({ sessionUpdate: 'agent_thought_chunk', content: { text: 'thinking' } });
        onUpdate({ sessionUpdate: 'tool_call', toolCallId: 'c1', name: 'run_code', title: 'ls' });
        onUpdate({ sessionUpdate: 'agent_message_chunk', content: { text: 'hello' } });
        return { stopReason: 'end_turn' };
      },
    });
    return Array.from(await collect(createAdapter({ acp, store: fakeStore(), toolActivity }).stream(request())));
  };

  const asText = await run('text');
  assert.deepEqual(asText.filter(c => c.type === 'block-end').map(c => c.block.type), ['reasoning', 'text']);
  assert.match(asText.filter(c => c.type === 'text-delta').map(c => c.text).join(''), /run_code/u);

  const asReasoning = await run('reasoning');
  assert.match(asReasoning.filter(c => c.type === 'reasoning-delta').map(c => c.text).join(''), /run_code/u);
  assert.equal(asReasoning.filter(c => c.type === 'text-delta').map(c => c.text).join(''), 'hello');
});

test('stream reports provider failures as an error finish', async () => {
  const acp = fakeAcp({
    prompt: async () => { throw new Error('insufficient balance (1008)'); },
  });
  const adapter = createAdapter({ acp, store: fakeStore() });
  const chunks = await collect(adapter.stream(request()));
  const finish = chunks.at(-1);
  assert.equal(finish.type, 'finish');
  assert.equal(finish.reason.kind, 'error');
  assert.match(finish.reason.failure.message, /insufficient balance/u);
});

test('stream rejects a request without user text', async () => {
  const adapter = createAdapter({ acp: fakeAcp({ prompt: async () => ({}) }), store: fakeStore() });
  await assert.rejects(async () => {
    for await (const chunk of adapter.stream(request({ messages: [] }))) void chunk;
  }, /no user text/u);
});

test('stream forwards the selected model and effort to the CLI session', async () => {
  const seen = [];
  const acp = fakeAcp({
    setModel: (...args) => seen.push(['model', ...args]),
    setConfigOption: (...args) => seen.push(['option', ...args]),
    prompt: async () => ({ stopReason: 'end_turn', usage: {} }),
  });
  const adapter = createAdapter({ acp, store: fakeStore(), permissionMode: 'auto' });
  await collect(adapter.stream(request({ model: 'minimax/MiniMax-M4', reasoningEffort: 'high' })));
  assert.deepEqual(seen[0], ['option', 'mvs_1', 'permissionMode', 'auto']);
  assert.ok(seen.some((entry) => entry[0] === 'model' && entry[2] === 'minimax/MiniMax-M4'));
  assert.ok(seen.some((entry) => entry[0] === 'option' && entry[2] === 'thinkingEffort' && entry[3] === 'high'));
});

test('auxiliary requests are delegated to the default model', async () => {
  const delegated = [];
  const adapter = createAdapter({
    acp: fakeAcp({ prompt: async () => ({}) }),
    store: fakeStore(),
    defaultSelection: async () => ({ provider: 'opencode-go', model: 'deepseek-v4.1-flash' }),
    delegateStream: (options) => {
      delegated.push(options);
      return (async function* emit() { yield { type: 'text-delta', index: 0, text: 'title' }; })();
    },
  });
  const chunks = await collect(adapter.stream(request({ purpose: 'session-title', reasoningEffort: 'high' })));
  assert.equal(chunks[0].text, 'title');
  assert.equal(delegated[0].provider, 'opencode-go');
  assert.equal(delegated[0].model, 'deepseek-v4.1-flash');
  assert.equal(delegated[0].reasoningEffort, undefined);
});

test('auxiliary requests fail clearly when the default route is this provider', async () => {
  const adapter = createAdapter({
    acp: fakeAcp({ prompt: async () => ({}) }),
    store: fakeStore(),
    defaultSelection: async () => ({ provider: PROVIDER, model: 'minimax/MiniMax-M4' }),
    delegateStream: () => { throw new Error('must not delegate'); },
  });
  await assert.rejects(async () => {
    for await (const chunk of adapter.stream(request({ purpose: 'compaction' }))) void chunk;
  }, /auxiliary model/u);
});


test('forwards the operator text, not the context notice appended after it', async () => {
  let forwarded = null;
  const acp = fakeAcp({
    prompt: async ({ blocks }) => { forwarded = blocks; return { stopReason: 'end_turn' }; },
  });
  const adapter = createAdapter({ acp, store: fakeStore() });
  const notice = 'Time sampled while preparing turn 2, step 1: 2026-12-12T16:22:34+08:00[Asia/Shanghai]\n'
    + 'Browser time zone for this request: Asia/Shanghai. Interpret otherwise-unqualified dates and times in this zone.\n'
    + 'Elapsed since the preceding model-visible message: 1h 55m 16s.';
  const messages = [
    { role: 'user', content: [{ type: 'text', text: 'real question' }], source: { kind: 'user' } },
    // A durable context contribution carries its own source kind.
    { role: 'user', content: [{ type: 'text', text: notice }], source: { kind: 'time-context', form: 'snapshot', sections: [] } },
    // The same notice without a source still must not become the prompt.
    { role: 'user', content: [{ type: 'text', text: notice }] },
  ];
  await collect(adapter.stream(request({ messages })));
  assert.deepEqual(forwarded, [{ type: 'text', text: 'real question' }]);
});

test('forwards image attachments, and accepts an attachment-only turn', async () => {
  let forwarded = null;
  const acp = fakeAcp({
    prompt: async ({ blocks }) => { forwarded = blocks; return { stopReason: 'end_turn' }; },
  });
  const adapter = createAdapter({ acp, store: fakeStore() });
  const image = { type: 'image', mediaType: 'image/png', data: 'aGVsbG8=' };
  await collect(adapter.stream(request({
    messages: [{ role: 'user', content: [image], source: { kind: 'user' } }],
  })));
  assert.deepEqual(forwarded, [{ type: 'image', mimeType: 'image/png', data: 'aGVsbG8=' }]);

  await collect(adapter.stream(request({
    messages: [{
      role: 'user',
      source: { kind: 'user' },
      content: [{ type: 'text', text: 'what is this?' }, image, { type: 'file', receiptId: 'r1' }],
    }],
  })));
  assert.equal(forwarded[0].type, 'text');
  assert.equal(forwarded[0].text, 'what is this?');
  assert.match(forwarded[1].text, /file attachment/u);
  assert.equal(forwarded[2].type, 'image');
});

test('keeps the question when many images fill the prompt budget', async () => {
  let forwarded = null;
  const acp = fakeAcp({
    prompt: async ({ blocks }) => { forwarded = blocks; return { stopReason: 'end_turn' }; },
  });
  const adapter = createAdapter({ acp, store: fakeStore() });
  const images = Array.from({ length: 12 }, (_, index) => ({
    type: 'image', mediaType: 'image/png', data: 'aW1n' + String(index),
  }));
  await collect(adapter.stream(request({
    messages: [{ role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text: 'compare these' }, ...images] }],
  })));
  assert.equal(forwarded[0].type, 'text');
  assert.equal(forwarded[0].text, 'compare these');
  assert.equal(forwarded.length, 8);
  assert.equal(forwarded.filter((block) => block.type === 'image').length, 7);
  assert.equal(forwarded[7].data, 'aW1n11');
});

test('resumes a stored conversation once per ACP child process', async () => {
  const prompts = [];
  const acp = fakeAcp({
    prompt: async ({ blocks }) => { prompts.push(blocks); return { stopReason: 'end_turn' }; },
  });
  const store = fakeStore();
  store.mirrors['dsh-9'] = { mcodeSessionId: 'mvs_9', dshSessionId: 'dsh-9', cwd: '/tmp', live: true };
  const adapter = createAdapter({ acp, store });
  await collect(adapter.stream(request({ sessionId: 'dsh-9' })));
  await collect(adapter.stream(request({ sessionId: 'dsh-9' })));
  assert.equal(acp.resumptions, 1, 'the second turn reuses the attached session');
  assert.equal(prompts.length, 2);

  acp.generation = 2; // the CLI restarted, so the session has to be resumed again
  await collect(adapter.stream(request({ sessionId: 'dsh-9' })));
  assert.equal(acp.resumptions, 2);
});

test('friendlyFailure adds guidance for an exhausted MiniMax balance', () => {
  const text = friendlyFailure('Internal error: MiniMax Code Runtime failed: insufficient balance (1008)');
  assert.match(text, /^Internal error: MiniMax Code Runtime failed: insufficient balance \(1008\)/);
  assert.match(text, /M3\.1-Flash/);
  assert.equal(friendlyFailure('boom'), 'boom');
});

test('listModels hydrates an asynchronously loaded store catalog and supports forced refresh', async () => {
  let sessionsCreated = 0;
  const acp = fakeAcp();
  const origNew = acp.newSession;
  acp.newSession = async (params) => { sessionsCreated += 1; return origNew(params); };
  const store = fakeStore();
  const adapter = createAdapter({ acp, store });

  // Simulate PluginStore finishing its async load after createAdapter().
  store.catalog = {
    models: [{ id: 'minimax/MiniMax-M4', name: 'M4', efforts: [] }],
    currentModelId: 'minimax/MiniMax-M4',
    fetchedAt: Date.now(),
  };

  const cached = await adapter.listModels(PROVIDER);
  assert.deepEqual(cached.map(m => m.id), ['minimax/MiniMax-M4']);
  assert.equal(sessionsCreated, 0, 'fresh persisted catalog avoids spawning a temp ACP session');

  const refreshed = await adapter.listModels(PROVIDER, { force: true });
  assert.equal(sessionsCreated, 1, 'force: true refreshes from ACP');
  assert.deepEqual(refreshed.map(m => m.id), ['minimax/MiniMax-M4', 'minimax/MiniMax-M3.1-Flash']);
});

test('forwards DSH durable ImageAttachmentRef blocks to MiniMax Code via attachments service', async () => {
  let forwarded = null;
  const png = Buffer.from('89504e470d0a1a0a', 'hex');
  const ref = { attachmentId: 'sha256:' + 'e'.repeat(64), mediaType: 'image/png', bytes: png.length, width: 100, height: 50, name: 'snap.png' };
  const acp = fakeAcp({
    prompt: async ({ blocks }) => { forwarded = blocks; return { stopReason: 'end_turn' }; },
  });
  const adapter = createAdapter({
    acp,
    store: fakeStore(),
    attachments: () => ({
      readImage: async r => {
        assert.strictEqual(r, ref);
        return { ref, data: new Uint8Array(png) };
      },
    }),
  });
  await collect(adapter.stream(request({
    messages: [{
      role: 'user',
      source: { kind: 'user' },
      content: [{ type: 'image', attachment: ref }, { type: 'text', text: 'describe' }],
    }],
  })));
  assert.deepEqual(forwarded, [
    { type: 'text', text: 'describe' },
    { type: 'image', mimeType: 'image/png', data: png.toString('base64') },
  ]);
});

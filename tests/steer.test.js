import { test } from 'node:test';
import assert from 'node:assert/strict';
import { CODEX, registerCodex } from '../host/codex.js';

const user = (text, id = 'u-' + text) => ({ id, role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text }] });
const assistant = text => ({ id: 'a-' + text, role: 'assistant', content: [{ type: 'text', text }] });

const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));
async function until(predicate, timeout = 2000) {
  const start = Date.now();
  for (;;) {
    const value = predicate();
    if (value) return value;
    if (Date.now() - start > timeout) throw new Error('timed out waiting for test state');
    await sleep(2);
  }
}

function collect(stream) {
  const state = { chunks: [], done: false, error: null };
  state.promise = (async () => {
    try {
      for await (const chunk of stream) state.chunks.push(chunk);
    } catch (error) {
      state.error = error;
    } finally {
      state.done = true;
    }
  })();
  return state;
}

// A stand-in for the DSH agent loop: the adapter receives one request per step,
// each with the surface messages derived at that boundary. Tests drive the
// remote run and the session event log explicitly.
function fixture(options = {}) {
  const runs = [];
  const steered = [];
  const effects = [];
  const listeners = new Map();
  const sessionEvents = [];
  const activityCalls = [];
  const steers = options.steers ?? [async () => {}];
  const agent = {
    session: { id: 's1', header: { cwd: '/workspace' }, snapshotEvents: () => sessionEvents },
  };
  const activity = {
    startTurn: (sessionId, turn, provider) => activityCalls.push(['start', sessionId, turn, provider]),
    finishTurn: (sessionId, turn, status, code) => activityCalls.push(['finish', sessionId, turn, status, code]),
    recordTool() {}, recordTurnDiff() {},
  };
  const ctx = {
    agents: { get: id => id === 's1' ? agent : undefined },
    get: () => undefined,
    workspaceRegistry: { get: () => undefined },
    codexBridgeSessions: {
      supportsFiles: true,
      profiles: () => [{ id: 'saved', alias: 'dev' }],
      bind: async () => {},
      run(input, hooks) {
        const run = { input, hooks };
        run.promise = new Promise((resolve, reject) => { run.resolve = resolve; run.reject = reject; });
        runs.push(run);
        return run.promise;
      },
      async steer(sessionId, texts) {
        steered.push({ sessionId, texts });
        const call = steers[Math.min(steered.length - 1, steers.length - 1)];
        return call(sessionId, texts);
      },
    },
    agentDefaultModel: { currentSelection: () => ({ provider: 'ordinary', model: 'default' }) },
    llm: { registerAdapter: (names, adapter) => { ctx.adapter = adapter; }, resolveCallConfig: async () => {} },
    connection: { fetch: { register: route => { ctx.route = route; return () => {}; } } },
    on: (event, listener, options) => { listeners.set(event, listener); listeners.set(event + ':options', options); },
    effect: fn => effects.push(fn()),
  };
  registerCodex(ctx, { activity, toolActivity: 'off' });
  const signal = new AbortController();
  const events = {
    assertGlobal() {
      assert.deepEqual(listeners.get('session/event:options'), { global: true });
    },
    splice(message, target = 'next-step') {
      const event = { type: 'agent/inbox/spliced', data: { target, start: 0, inserted: [message] } };
      sessionEvents.push(event);
      listeners.get('session/event')?.({ id: 's1' }, event);
    },
    turnStart() { sessionEvents.push({ type: 'turn/start' }); },
  };
  events.assertGlobal();
  const stream = async (messages, controller = signal) => {
    const call = await ctx.adapter.prepareCall(CODEX, 'codex');
    return call.stream({ sessionId: 's1', model: 'codex', signal: controller.signal, messages });
  };
  return { ctx, runs, steered, activityCalls, events, signal, stream, effects, agent, listeners };

}

const textOf = chunks => chunks.filter(c => c.type === 'text-delta').map(c => c.text).join('');
const finishOf = chunks => chunks.find(c => c.type === 'finish');

test('ends a step at the steering boundary and continues the same remote turn from the next step', async () => {
  const f = fixture();
  const first = collect(await f.stream([user('first')]));
  await until(() => f.runs.length === 1);
  f.runs[0].hooks.emit({ type: 'text', id: 'a1', text: 'Hello ' });
  await until(() => textOf(first.chunks) === 'Hello ');

  // The harness accepts a steering message: spliced is persisted to the session log.
  const steer = user('steer me');
  f.events.splice(steer);
  await first.promise;
  assert.equal(textOf(first.chunks), 'Hello ');
  assert.equal(finishOf(first.chunks).reason.kind, 'stop');
  assert.equal(f.steered.length, 0, 'steering is forwarded on the next step, not inside the current one');
  assert.equal(f.runs[0].input.signal.aborted, false, 'a yield must not abort the remote turn');
  assert.deepEqual(f.activityCalls.map(call => call[0]), ['start'], 'a yielded step does not finish the turn');

  const second = collect(await f.stream([user('first'), assistant('Hello '), steer]));
  await until(() => f.steered.length === 1);
  assert.deepEqual(f.steered[0], { sessionId: 's1', texts: ['steer me'] });
  f.runs[0].hooks.emit({ type: 'text', id: 'a1', text: 'Hello world', complete: true });
  f.runs[0].hooks.emit({ type: 'usage', usage: { inputTokens: 10, outputTokens: 3, cachedInputTokens: 4 } });
  f.runs[0].resolve();
  await second.promise;

  assert.equal(f.runs.length, 1, 'no second remote turn is started');
  assert.equal(textOf(second.chunks), 'world');
  assert.equal(second.error, null);
  assert.equal(finishOf(second.chunks).reason.kind, 'stop');
  assert.deepEqual(second.chunks.filter(c => c.type === 'usage'), [{
    type: 'usage', usage: { inputTokens: 10, outputTokens: 3, cacheReadTokens: 4 },
  }]);
  assert.deepEqual(f.activityCalls.map(call => call[0]), ['start', 'finish']);
  assert.deepEqual(f.activityCalls.at(-1), ['finish', 's1', 1, 'completed', 'CODEX_BRIDGE_ERROR']);
});

test('flushes buffered output and usage from a finished turn, then delivers the message as a new turn', async () => {
  const f = fixture();
  const first = collect(await f.stream([user('first')]));
  await until(() => f.runs.length === 1);
  f.runs[0].hooks.emit({ type: 'text', id: 'a1', text: 'start' });
  await until(() => textOf(first.chunks) === 'start');

  const steer = user('after the end');
  f.events.splice(steer);
  await first.promise;
  // The remote turn finishes while the adapter is detached; its tail waits in the queue.
  f.runs[0].hooks.emit({ type: 'text', id: 'a1', text: 'start tail', complete: true });
  f.runs[0].hooks.emit({ type: 'usage', usage: { inputTokens: 5, outputTokens: 2 } });
  f.runs[0].resolve();
  await sleep(10);

  const second = collect(await f.stream([user('first'), assistant('start'), steer]));
  await until(() => f.runs.length === 2);
  assert.equal(f.steered.length, 0, 'a settled turn cannot be steered');
  assert.equal(f.runs[1].input.text, 'after the end');
  f.runs[1].hooks.emit({ type: 'text', id: 'b1', text: 'fresh answer', complete: true });
  f.runs[1].resolve();
  await second.promise;

  assert.equal(textOf(second.chunks), ' tailfresh answer');
  assert.equal(second.chunks.filter(c => c.type === 'usage').length, 1, 'usage is reported once for the finished turn');
  assert.equal(second.chunks.at(-1).reason.kind, 'stop');
  assert.equal(f.activityCalls.filter(call => call[0] === 'start').length, 2);
  assert.equal(f.activityCalls.filter(call => call[0] === 'finish').length, 1);
});

test('sends every claimed steering text as its own item and ignores runtime context', async () => {
  const f = fixture();
  const first = collect(await f.stream([user('first')]));
  await until(() => f.runs.length === 1);
  f.runs[0].hooks.emit({ type: 'text', id: 'a1', text: 'working', complete: false });
  await until(() => textOf(first.chunks) === 'working');

  const one = user('first steer', 'u-one');
  const two = user('second steer', 'u-two');
  const context = { id: 'ctx-1', role: 'user', source: { kind: 'runtime-context' }, content: [{ type: 'text', text: 'auto context' }] };
  f.events.splice(one);
  await first.promise;

  const second = collect(await f.stream([user('first'), assistant('working'), one, context, two]));
  await until(() => f.steered.length === 1);
  assert.deepEqual(f.steered[0].texts, ['first steer', 'second steer']);
  f.runs[0].hooks.emit({ type: 'text', id: 'a1', text: 'working done', complete: true });
  f.runs[0].resolve();
  await second.promise;
  assert.equal(textOf(second.chunks), ' done');
  assert.equal(f.runs.length, 1);
});

test('re-delivers as a new turn when steer is definitely refused', async () => {
  const f = fixture({
    steers: [async () => { throw Object.assign(new Error('turn is gone'), { code: 'not_running' }); }],
  });
  const first = collect(await f.stream([user('first')]));
  await until(() => f.runs.length === 1);
  f.runs[0].hooks.emit({ type: 'text', id: 'a1', text: 'part', complete: false });
  await until(() => textOf(first.chunks) === 'part');
  const steer = user('keep me', 'u-keep');
  f.events.splice(steer);
  await first.promise;

  const second = collect(await f.stream([user('first'), assistant('part'), steer]));
  await until(() => f.steered.length === 1);
  await sleep(10);
  assert.equal(f.runs.length, 1, 'the refused steer waits for the running turn to finish');
  f.runs[0].hooks.emit({ type: 'text', id: 'a1', text: 'part tail', complete: true });
  f.runs[0].resolve();
  await until(() => f.runs.length === 2);
  assert.equal(f.runs[1].input.text, 'keep me');
  f.runs[1].hooks.emit({ type: 'text', id: 'b1', text: 'answered', complete: true });
  f.runs[1].resolve();
  await second.promise;
  assert.equal(textOf(second.chunks), ' tailanswered');
  assert.equal(second.chunks.at(-1).reason.kind, 'stop');
});

test('does not resend after an ambiguous steer timeout', async () => {
  const f = fixture({
    steers: [async () => { throw Object.assign(new Error('turn/steer timed out.'), { code: 'rpc_timeout' }); }],
  });
  const first = collect(await f.stream([user('first')]));
  await until(() => f.runs.length === 1);
  f.runs[0].hooks.emit({ type: 'text', id: 'a1', text: 'part', complete: false });
  await until(() => textOf(first.chunks) === 'part');
  const steer = user('maybe sent', 'u-maybe');
  f.events.splice(steer);
  await first.promise;

  const second = collect(await f.stream([user('first'), assistant('part'), steer]));
  await second.promise;
  assert.equal(f.steered.length, 1);
  assert.equal(f.runs.length, 1, 'an ambiguous result must not start a duplicate turn');
  const finish = finishOf(second.chunks);
  assert.equal(finish.reason.kind, 'error');
  assert.match(finish.reason.failure.message, /timed out/);
  assert.deepEqual(f.activityCalls.at(-1), ['finish', 's1', 1, 'error', 'CODEX_BRIDGE_ERROR']);
});

test('a dropped transport after the steer RPC is treated as ambiguous', async () => {
  const f = fixture({
    steers: [async () => { throw Object.assign(new Error('The connection is closed.'), { code: 'ssh_disconnected' }); }],
  });
  const first = collect(await f.stream([user('first')]));
  await until(() => f.runs.length === 1);
  f.runs[0].hooks.emit({ type: 'text', id: 'a1', text: 'part', complete: false });
  await until(() => textOf(first.chunks) === 'part');
  const steer = user('maybe sent', 'u-drop');
  f.events.splice(steer);
  await first.promise;

  const second = collect(await f.stream([user('first'), assistant('part'), steer]));
  await second.promise;
  assert.equal(f.steered.length, 1);
  assert.equal(f.runs.length, 1, 'a disconnected steer must not be re-sent as a new turn');
  const finish = finishOf(second.chunks);
  assert.equal(finish.reason.kind, 'error');
  assert.match(finish.reason.failure.message, /connection is closed/);
});

test('does not yield for messages that carry images or files', async () => {
  const f = fixture();
  const first = collect(await f.stream([user('first')]));
  await until(() => f.runs.length === 1);
  f.runs[0].hooks.emit({ type: 'text', id: 'a1', text: 'working' });
  await until(() => textOf(first.chunks) === 'working');

  const image = {
    id: 'u-image', role: 'user', source: { kind: 'user' },
    content: [{ type: 'text', text: 'look' }, { type: 'image', attachment: { attachmentId: 'sha256:x' } }],
  };
  f.events.splice(image);
  await sleep(15);
  assert.equal(first.done, false, 'the step keeps streaming while a non-text steer waits');
  f.runs[0].hooks.emit({ type: 'text', id: 'a1', text: 'working more', complete: true });
  f.runs[0].resolve();
  await first.promise;
  assert.equal(textOf(first.chunks), 'working more');
  assert.equal(finishOf(first.chunks).reason.kind, 'stop');
  assert.equal(f.steered.length, 0);
});

test('yields cleanly even when no assistant text has been emitted yet', async () => {
  const f = fixture();
  const first = collect(await f.stream([user('first')]));
  await until(() => f.runs.length === 1);
  const steer = user('early steer', 'u-early');
  f.events.splice(steer);
  await first.promise;
  assert.equal(first.error, null);
  assert.equal(textOf(first.chunks), '');
  assert.equal(finishOf(first.chunks).reason.kind, 'stop');
  assert.equal(f.runs[0].input.signal.aborted, false);

  const second = collect(await f.stream([user('first'), assistant(''), steer]));
  await until(() => f.steered.length === 1);
  assert.deepEqual(f.steered[0].texts, ['early steer']);
  f.runs[0].hooks.emit({ type: 'text', id: 'a1', text: 'continued', complete: true });
  f.runs[0].resolve();
  await second.promise;
  assert.equal(textOf(second.chunks), 'continued');
});

test('ignores next-turn splices and starts a fresh turn after the DSH turn number changes', async () => {
  const f = fixture();
  const first = collect(await f.stream([user('first')]));
  await until(() => f.runs.length === 1);
  f.runs[0].hooks.emit({ type: 'text', id: 'a1', text: 'done', complete: true });
  // Queue mode appends to next-turn, never to next-step.
  f.events.splice(user('queued', 'u-queued'), 'next-turn');
  await sleep(10);
  assert.equal(first.done, false);
  f.runs[0].resolve();
  await first.promise;
  assert.equal(textOf(first.chunks), 'done');

  // A second DSH turn gets a fresh delivery ledger: the same text is new again.
  f.events.turnStart();
  const second = collect(await f.stream([user('first'), assistant('done'), user('queued', 'u-queued')]));
  await until(() => f.runs.length === 2);
  assert.equal(f.runs[1].input.text, 'queued');
  f.runs[1].hooks.emit({ type: 'text', id: 'b1', text: 'ok', complete: true });
  f.runs[1].resolve();
  await second.promise;
  assert.equal(textOf(second.chunks), 'ok');
  assert.equal(f.steered.length, 0);
});

test('an aborted turn signal stops the remote turn and reports aborted', async () => {
  const f = fixture();
  const first = collect(await f.stream([user('first')]));
  await until(() => f.runs.length === 1);
  f.runs[0].hooks.emit({ type: 'text', id: 'a1', text: 'before stop' });
  await until(() => textOf(first.chunks) === 'before stop');
  f.runs[0].reject(Object.assign(new Error('已停止。'), { name: 'AbortError' }));
  f.signal.abort(new Error('已停止。'));
  await first.promise;
  const finish = finishOf(first.chunks);
  assert.equal(finish.reason.kind, 'aborted');
  assert.deepEqual(f.activityCalls.at(-1), ['finish', 's1', 1, 'aborted', 'CODEX_BRIDGE_ERROR']);
});

test('a new DSH turn after an aborted yield starts a fresh remote turn instead of reusing the dead one', async () => {
  const f = fixture();
  f.events.turnStart();
  const first = collect(await f.stream([user('first')]));
  await until(() => f.runs.length === 1);
  f.runs[0].hooks.emit({ type: 'text', id: 'a1', text: 'part' });
  await until(() => textOf(first.chunks) === 'part');
  const steer = user('never delivered', 'u-lost');
  f.events.splice(steer);
  await first.promise;

  // The DSH turn was stopped before its next step: the remote turn dies with it.
  f.signal.abort(new Error('已停止。'));
  f.runs[0].reject(Object.assign(new Error('已停止。'), { name: 'AbortError' }));
  await sleep(10);

  // A new DSH turn begins (new turn/start) with a brand new user message.
  const nextSignal = new AbortController();
  f.events.turnStart();
  const second = collect(await f.stream([
    user('first'), { role: 'assistant', id: 'a-first', content: [{ type: 'text', text: 'part' }] },
    user('brand new', 'u-new'),
  ], nextSignal));
  await until(() => f.runs.length === 2);
  assert.equal(f.runs[1].input.text, 'brand new');
  assert.equal(f.steered.length, 0);
  f.runs[1].hooks.emit({ type: 'text', id: 'b1', text: 'fresh', complete: true });
  f.runs[1].resolve();
  await second.promise;
  assert.equal(textOf(second.chunks), 'fresh');
});

test('a refused multi-message steer keeps the earlier texts when it becomes one fresh turn', async () => {
  const f = fixture({
    steers: [async () => { throw Object.assign(new Error('gone'), { code: 'not_running' }); }],
  });
  const first = collect(await f.stream([user('first')]));
  await until(() => f.runs.length === 1);
  f.runs[0].hooks.emit({ type: 'text', id: 'a1', text: 'x', complete: true });
  await until(() => textOf(first.chunks) === 'x');
  const one = user('one', 'u-one');
  f.events.splice(one);
  await first.promise;

  const second = collect(await f.stream([user('first'), assistant('x'), one, user('two', 'u-two')]));
  await until(() => f.steered.length === 1);
  f.runs[0].resolve();
  await until(() => f.runs.length === 2);
  assert.equal(f.runs[1].input.text, 'one\n\ntwo');
  f.runs[1].hooks.emit({ type: 'text', id: 'b1', text: 'ok', complete: true });
  f.runs[1].resolve();
  await second.promise;
  assert.equal(textOf(second.chunks), 'ok');
});

test('a yielded step that never gets another step closes its activity turn on turn/end', async () => {
  const f = fixture();
  const first = collect(await f.stream([user('first')]));
  await until(() => f.runs.length === 1);
  f.runs[0].hooks.emit({ type: 'text', id: 'a1', text: 'partial', complete: true });
  await until(() => textOf(first.chunks) === 'partial');
  // The user cancels the pending steering message before the harness claims it.
  f.events.splice(user('cancelled', 'u-cancel'));
  await first.promise;
  assert.deepEqual(f.activityCalls.map(call => call[0]), ['start']);
  f.listeners.get('session/event')?.({ id: 's1' }, { type: 'turn/end', data: { turn: 1, reason: { kind: 'completed' } } });
  assert.deepEqual(f.activityCalls.at(-1), ['finish', 's1', 1, 'completed', 'CODEX_BRIDGE_ERROR']);

  // A later step of the (now finished) turn cannot reuse the yielded remote turn.
  f.events.turnStart();
  const second = collect(await f.stream([user('first'), assistant('partial'), user('next', 'u-next')]));
  await until(() => f.runs.length === 2);
  assert.equal(f.runs[1].input.text, 'next');
  f.runs[1].hooks.emit({ type: 'text', id: 'b1', text: 'ok', complete: true });
  f.runs[1].resolve();
  await second.promise;
  assert.equal(textOf(second.chunks), 'ok');
});

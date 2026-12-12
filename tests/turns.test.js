import assert from 'node:assert/strict';
import test from 'node:test';

import { blocksText, modelSelectionEvent, renderTurns, titleEvent, titleFor, usageOf } from '../host/turns.js';

const turn = (overrides = {}) => ({
  userText: 'hello',
  userImages: 0,
  text: 'hi',
  reasoning: '',
  tools: [],
  usage: null,
  complete: true,
  updatedAt: 0,
  ...overrides,
});

test('renderTurns keeps seq contiguous and starts at the stored offset', () => {
  const { events, nextSeq, nextTurn } = renderTurns({
    turns: [turn(), turn({ userText: 'again', text: 'sure' })],
    startTurn: 3,
    startSeq: 40,
    startTime: 1_000,
    modelId: 'minimax/MiniMax-M4',
    seedSystemMessage: true,
  });
  events.forEach((event, index) => assert.equal(event.seq, 40 + index));
  assert.equal(nextSeq, 40 + events.length);
  assert.equal(nextTurn, 5);
  for (let index = 1; index < events.length; index += 1) {
    assert.ok(events[index].time >= events[index - 1].time, 'time must not decrease');
  }
});

test('renderTurns writes the system prompt only on the first turn', () => {
  const { events } = renderTurns({
    turns: [turn(), turn()],
    startTurn: 1,
    modelId: 'm',
    seedSystemMessage: true,
  });
  assert.equal(events.filter((event) => event.type === 'system/message').length, 1);
});

test('renderTurns pairs every tool result with its call through sourceEventSeqs', () => {
  const tools = [
    { id: 'call_1', name: 'run_code', title: '', input: '{"code":"1"}', output: 'out', isError: false },
    { id: 'call_2', name: 'run_code', title: '', input: '{}', output: 'boom', isError: true },
  ];
  const { events } = renderTurns({ turns: [turn({ tools })], startTurn: 1, modelId: 'm' });
  const calls = events.filter((event) => event.type === 'tool/call');
  const results = events.filter((event) => event.type === 'tool/result');
  assert.equal(calls.length, 2);
  assert.equal(results.length, 2);
  results.forEach((result, index) => {
    assert.deepEqual(result.sourceEventSeqs, [calls[index].seq]);
    assert.equal(result.data.message.toolCallId, calls[index].data.callId);
  });
  assert.equal(results[1].data.message.isError, true);
  const assistant = events.find((event) => event.type === 'assistant/message');
  assert.deepEqual(
    assistant.data.message.content.map((block) => block.type),
    ['text', 'tool-call', 'tool-call'],
  );
  assert.equal(assistant.data.message.source.provider, 'minimax-code');
});

test('renderTurns keeps reasoning ahead of text and records usage', () => {
  const { events } = renderTurns({
    turns: [turn({ reasoning: 'thinking', usage: { inputTokens: 7, outputTokens: 3, totalTokens: 10 } })],
    startTurn: 1,
    modelId: 'm',
  });
  const assistant = events.find((event) => event.type === 'assistant/message');
  assert.deepEqual(assistant.data.message.content.map((block) => block.type), ['reasoning', 'text']);
  assert.deepEqual(assistant.data.usage, { inputTokens: 7, outputTokens: 3, totalTokens: 10 });
});

test('renderTurns only decorates surface events', () => {
  const { events } = renderTurns({ turns: [turn()], startTurn: 1, modelId: 'm' });
  for (const event of events) {
    const surface = ['system/message', 'user/message', 'assistant/message', 'tool/result'].includes(event.type);
    assert.equal(event.surfaceOp === 'append', surface, event.type);
  }
});

test('titleFor prefers the first meaningful user line', () => {
  assert.equal(titleFor([turn({ userText: '\n\n  ## Fix the build  \nmore' })]), 'Fix the build');
  assert.equal(titleFor([turn({ userText: 'x'.repeat(80) })]).length, 60);
  assert.equal(titleFor([turn({ userText: '' })]), 'MiniMax Code 会话');
});

test('usageOf maps ACP usage onto the harness token shape', () => {
  assert.deepEqual(usageOf({ inputTokens: 10, outputTokens: 2, totalTokens: 12, cachedReadTokens: 4 }), {
    inputTokens: 10,
    outputTokens: 2,
    totalTokens: 12,
    cacheReadTokens: 4,
  });
  assert.deepEqual(usageOf({}), { inputTokens: 0, outputTokens: 0 });
});

test('title and model selection events carry the expected payloads', () => {
  assert.deepEqual(titleEvent('T', 3), {
    type: 'session/title',
    data: { title: 'T', messageSeqs: [3], source: { kind: 'fallback' } },
  });
  assert.deepEqual(modelSelectionEvent('minimax-code', 'm'), {
    type: 'model/selection',
    data: { provider: 'minimax-code', model: 'm' },
  });
});

test('blocksText joins only text blocks', () => {
  assert.equal(blocksText([{ type: 'text', text: 'a' }, { type: 'image' }, { type: 'text', text: 'b' }]), 'a\nb');
});

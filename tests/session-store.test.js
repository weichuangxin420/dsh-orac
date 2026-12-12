import assert from 'node:assert/strict';
import { mkdir, mkdtemp, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';

import { cleanUserText, indexSessions, readTranscript, turnsFromRows } from '../host/session-store.js';

function encode(id) {
  return Buffer.from(id, 'utf8').toString('base64').replace(/=+$/u, '');
}

async function fixture(sessionId, rows, manifest = {}) {
  const root = await mkdtemp(path.join(os.tmpdir(), 'mcode-store-'));
  const directory = path.join(root, '2026', '12', '12', '10-00-00-000-session_' + encode(sessionId));
  await mkdir(directory, { recursive: true });
  await writeFile(path.join(directory, 'messages.jsonl'), rows.map((row) => JSON.stringify(row)).join('\n') + '\n');
  await writeFile(path.join(directory, 'manifest.json'), JSON.stringify({ sessionId, ...manifest }));
  return { root, directory };
}

test('indexSessions decodes the base64 session id from directory names', async () => {
  const sessionId = 'mvs_0123456789abcdef';
  const { root, directory } = await fixture(sessionId, []);
  const index = await indexSessions(root);
  assert.equal(index.get(sessionId), directory);
});

test('indexSessions tolerates a missing root', async () => {
  const index = await indexSessions(path.join(os.tmpdir(), 'definitely-missing-minimax-store'));
  assert.equal(index.size, 0);
});

test('readTranscript skips torn lines and reads updatedAt from the manifest', async () => {
  const { directory } = await fixture('mvs_a', [{ message: { role: 'user', content: [] } }], { updatedAtMs: 42 });
  await writeFile(path.join(directory, 'messages.jsonl'), '{"message":{"role":"user","content":[]}}\n{"broken\n');
  const { rows, updatedAt } = await readTranscript(directory);
  assert.equal(rows.length, 1);
  assert.equal(updatedAt, 42);
});

test('cleanUserText removes CLI context notices', () => {
  const raw = '<system-reminder>\n<agent-context>\n  sessionId: mvs_x\n</agent-context>\n</system-reminder>\n\nReply with exactly: OK';
  assert.equal(cleanUserText(raw), 'Reply with exactly: OK');
});

test('turnsFromRows folds assistant text, thinking, tool calls and results', () => {
  const rows = [
    { message: { role: 'user', content: [{ type: 'text', text: '<system-reminder>x</system-reminder>\nrun ls' }] } },
    {
      message: {
        role: 'assistant',
        content: [
          { type: 'thinking', thinking: 'let me look' },
          { type: 'text', text: 'running' },
          { type: 'toolCall', id: 'call_1', name: 'run_code', arguments: { code: 'ls' } },
        ],
      },
    },
    { message: { role: 'toolResult', toolCallId: 'call_1', toolName: 'run_code', content: [{ type: 'text', text: 'a.txt' }] } },
    { message: { role: 'assistant', content: [{ type: 'text', text: 'done' }] } },
  ];
  const turns = turnsFromRows(rows);
  assert.equal(turns.length, 1);
  assert.equal(turns[0].userText, 'run ls');
  assert.equal(turns[0].reasoning, 'let me look');
  assert.equal(turns[0].text, 'running\n\ndone');
  assert.equal(turns[0].tools.length, 1);
  assert.equal(turns[0].tools[0].output, 'a.txt');
  assert.match(turns[0].tools[0].input, /"ls"/u);
});

test('turnsFromRows starts a new turn per user message and ignores orphans', () => {
  const rows = [
    { message: { role: 'assistant', content: [{ type: 'text', text: 'orphan' }] } },
    { message: { role: 'user', content: [{ type: 'text', text: 'one' }] } },
    { message: { role: 'assistant', content: [{ type: 'text', text: 'a' }] } },
    { message: { role: 'user', content: [{ type: 'text', text: 'two' }] } },
    { message: { role: 'assistant', content: [{ type: 'text', text: 'b' }] } },
  ];
  const turns = turnsFromRows(rows);
  assert.deepEqual(turns.map((entry) => entry.userText), ['one', 'two']);
  assert.deepEqual(turns.map((entry) => entry.text), ['a', 'b']);
});

test('turnsFromRows marks failed tool results', () => {
  const rows = [
    { message: { role: 'user', content: [{ type: 'text', text: 'go' }] } },
    { message: { role: 'assistant', content: [{ type: 'toolCall', id: 'c1', name: 'run_code', arguments: {} }] } },
    { message: { role: 'toolResult', toolCallId: 'c1', isError: true, content: [{ type: 'text', text: 'nope' }] } },
  ];
  const [turn] = turnsFromRows(rows);
  assert.equal(turn.tools[0].isError, true);
  assert.equal(turn.tools[0].status, 'failed');
});


test('cleanUserText strips the harness context notice', () => {
  const text = '<system-reminder>\n<agent-context>\n  date: Sat Dec 12 2026 16:22 GMT+0800\n</agent-context>\n</system-reminder>\n\n'
    + 'Time sampled while preparing turn 4, step 1: 2026-12-12T16:22:34+08:00[Asia/Shanghai]\n'
    + 'Browser time zone for this request: Asia/Shanghai. Interpret otherwise-unqualified dates and times in this zone.\n'
    + 'Elapsed since the preceding model-visible message: 1h 55m 16s.';
  assert.equal(cleanUserText(text), '');
  assert.equal(cleanUserText('real question\n' + text), 'real question');
});

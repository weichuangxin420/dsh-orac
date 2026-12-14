import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdir, mkdtemp, realpath, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { createClaudeCode } from '../host/claude-code.js';
import { createCodexCli } from '../host/codex-cli.js';
import { existingImports } from '../host/history.js';
import { codexLimits, localQuota } from '../host/quota.js';
import { cliVersion } from '../host/diagnostics.js';

async function fixture(t) {
  const cwd = await realpath(await mkdtemp(path.join(os.tmpdir(), 'orac-history-')));
  t.after(() => rm(cwd, { recursive: true, force: true, maxRetries: 4 }));
  return { cwd, directory: path.join(cwd, 'bind'), historyRoot: path.join(cwd, 'projects') };
}

test('Claude imports only text from the selected workspace and detects existing bindings on disk', async t => {
  const { cwd, directory, historyRoot } = await fixture(t);
  const dir = path.join(historyRoot, cwd.replace(/[^a-zA-Z0-9]/gu, '-'));
  await mkdir(dir, { recursive: true });
  const route = createClaudeCode({ directory, historyRoot, command: process.execPath });
  t.after(() => route.dispose());
  for (const id of ['orig', 'foreign']) {
    const rows = [
      { type: 'user', message: { content: 'First question' } },
      { type: 'assistant', message: { content: [{ type: 'text', text: 'Hello' }] } },
      { type: 'user', message: { content: [{ type: 'tool_result', content: 'output' }] } },
      { type: 'user', message: { content: 'Next question' } },
      { type: 'assistant', message: { content: 'Last reply' } },
    ].map(row => JSON.stringify({ ...row, sessionId: id, cwd: id === 'orig' ? cwd : path.join(cwd, 'other') }));
    await writeFile(path.join(dir, id + '.jsonl'), rows.join('\n'));
  }
  const sessions = await route.listHistory(cwd);
  assert.equal(sessions.length, 1);
  assert.equal(sessions[0].preview, 'Last reply');
  await assert.rejects(route.loadHistory('foreign', cwd), /工作区/);
  await assert.rejects(route.loadHistory('../orig', cwd), /工作区/);
  const { turns } = await route.loadHistory('orig', cwd);
  assert.deepEqual(turns.map(t => t.userText), ['First question', 'Next question']);
  await route.bindExisting({ sessionId: 's1', workspace: cwd, externalId: 'orig' });
  const known = await existingImports(directory, cwd, [{ header: { cwd, id: 's1' } }]);
  assert.equal(known.get('orig'), 's1');
  assert.equal((await existingImports(directory, cwd, [])).size, 0);
});

test('local Codex lists workspace threads, reads previews and resumes the original ID without thread/start', async t => {
  const { cwd, directory } = await fixture(t);
  const calls = [];
  const turn = { items: [
    { type: 'userMessage', content: [{ type: 'text', text: 'Question' }] },
    { type: 'commandExecution', command: 'test' },
    { type: 'agentMessage', text: 'Answer' },
  ] };
  const thread = { cwd, id: 'thread-1', preview: 'Question', turns: [turn] };
  let stopped = 0;
  const route = createCodexCli({ command: process.execPath, directory, makeClient: opts => ({
    stop() { stopped++; }, notify() {}, running: true,
    async request(method, params) {
      calls.push([method, params]);
      switch (method) {
        case 'thread/list': return { data: [thread, { id: 'foreign', cwd: 'other' }] };
        case 'thread/turns/list': return { data: [turn] };
        case 'thread/read': return { thread };
        case 'account/rateLimits/read': return { rateLimits: { primary: { usedPercent: 23 } } };
        case 'thread/resume': return { thread };
        case 'turn/start':
          queueMicrotask(() => opts.onNotification('turn/completed', { turn: { id: 't', status: 'completed' } }));
          return { turn: { id: 't' } };
        default: return {};
      }
    },
  }) });
  t.after(() => route.dispose());
  const list = await route.listHistory(cwd);
  assert.equal(list.length, 1);
  assert.equal(list[0].preview, 'Answer');
  assert.equal((await route.loadHistory(thread.id, cwd)).turns[0].text, 'Answer');
  await assert.rejects(route.loadHistory('foreign', cwd), /工作区/);
  assert.equal(stopped, 3);
  await route.bindExisting({ sessionId: 's', externalId: thread.id, workspace: cwd });
  await route.run({ sessionId: 's', workspace: cwd, signal: t.signal, text: 'next' }, { emit() {} });
  assert.equal(calls.find(([key]) => key === 'thread/resume')[1].threadId, thread.id);
  assert.ok(!calls.some(([key]) => key === 'thread/start'));
  await route.refreshQuota('s');
  assert.equal((await route.sessionInfo('s')).rateLimits.primary.usedPercent, 23);
});

test('quota notifications supersede earlier reads and drop unrelated or expired windows', async t => {
  const quota = localQuota(() => {});
  const pending = Promise.withResolvers();
  const read = quota.refresh('s', { request: () => pending.promise }, t.signal);
  quota.update('s', { rateLimitsByLimitId: { codex: { primary: { usedPercent: 71 } } } });
  pending.resolve({ rateLimits: { primary: { usedPercent: 88 } } });
  await read;
  assert.equal(quota.read('s').rateLimits.primary.usedPercent, 71);
  assert.deepEqual(quota.read('other'), {});
  assert.equal(codexLimits({ rateLimits: { limitId: 'other', primary: { usedPercent: 0 } } }), null);
  assert.equal(codexLimits({ rateLimits: { primary: { usedPercent: null } } }), null);
  assert.equal(codexLimits({ rateLimits: { primary: { usedPercent: 1, resetsAt: 42 } } }), null);
});

test('version probes return only the version', async () => {
  assert.equal(await cliVersion(process.execPath), process.versions.node);
  assert.equal(await cliVersion(undefined), null);
});

test('Claude history preview falls back to full scan when a single line exceeds 64 KiB', async t => {
  const { cwd, directory, historyRoot } = await fixture(t);
  const dir = path.join(historyRoot, cwd.replace(/[^a-zA-Z0-9]/gu, '-'));
  await mkdir(dir, { recursive: true });
  const route = createClaudeCode({ directory, historyRoot, command: process.execPath });
  t.after(() => route.dispose());
  const huge = 'A'.repeat(90 * 1024);
  const rows = [
    { type: 'user', sessionId: 'big-line', cwd, message: { content: 'Prompt ' + huge } },
    { type: 'assistant', sessionId: 'big-line', cwd, message: { content: 'Answer ' + huge } },
  ].map(row => JSON.stringify(row));
  await writeFile(path.join(dir, 'big-line.jsonl'), rows.join('\n') + '\n');
  const sessions = await route.listHistory(cwd);
  assert.equal(sessions.length, 1);
  assert.equal(sessions[0].sessionId, 'big-line');
  assert.match(sessions[0].title, /^Prompt A+/);
});

test('Codex loadHistory prefers paginated thread/turns/list and falls back to thread/read on -32601', async t => {
  const { cwd, directory } = await fixture(t);
  const calls = [];
  const turnA = { items: [{ type: 'userMessage', content: [{ type: 'text', text: 'First' }] }, { type: 'agentMessage', text: 'One' }] };
  const turnB = { items: [{ type: 'userMessage', content: [{ type: 'text', text: 'Second' }] }, { type: 'agentMessage', text: 'Two' }] };
  let failTurnsList = false;
  const route = createCodexCli({
    command: process.execPath, directory,
    makeClient: () => ({
      stop() {}, notify() {}, running: true,
      async request(method, params) {
        calls.push([method, params]);
        if (method === 'thread/read') {
          return {
            thread: {
              id: params.threadId, cwd, model: 'gpt-6.3-astra',
              ...(params.includeTurns ? { turns: [turnA, turnB] } : {}),
            },
          };
        }
        if (method === 'thread/turns/list') {
          if (failTurnsList) throw Object.assign(new Error('Method not found'), { rpcCode: -32601 });
          if (!params.cursor) return { data: [turnB], nextCursor: 'p2' };
          return { data: [turnA] };
        }
        return {};
      },
    }),
  });
  t.after(() => route.dispose());

  // Paginated path must never request includeTurns: true.
  const paged = await route.loadHistory('t-paged', cwd);
  assert.deepEqual(paged.turns.map(item => item.userText), ['First', 'Second']);
  assert.equal(calls.some(([m, p]) => m === 'thread/read' && p.includeTurns === true), false);

  // Fallback path when thread/turns/list is unsupported (-32601).
  calls.length = 0;
  failTurnsList = true;
  const fallback = await route.loadHistory('t-legacy', cwd);
  assert.deepEqual(fallback.turns.map(item => item.userText), ['First', 'Second']);
  assert.equal(calls.some(([m, p]) => m === 'thread/read' && p.includeTurns === true), true);
});

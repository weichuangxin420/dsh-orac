import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

import { AcpClient, AcpError } from '../host/acp.js';

async function makeMockAgent(scriptBody) {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'orac-acp-test-'));
  const file = path.join(dir, 'agent.mjs');
  await writeFile(file, scriptBody, 'utf8');
  return {
    file,
    cleanup: () => rm(dir, { recursive: true, force: true }),
  };
}

test('AcpClient handles spawn failures (ENOENT) cleanly without leaving broken state', async () => {
  const exits = [];
  const client = new AcpClient({
    name: 'missing',
    command: '/nonexistent/path/to/orac-missing-cli',
    arguments: ['acp'],
    onExit: err => exits.push(err),
  });
  await assert.rejects(client.initialize(), err => err.code === 'ENOENT');
  assert.equal(client.running, false);
  assert.equal(exits.length, 1);
  assert.equal(exits[0].code, 'ENOENT');
});

test('AcpClient isolates a replacement process from a retired child exiting late', async () => {
  // Child ignores first SIGTERM briefly before exiting so its close event arrives after a new child starts.
  const agent = await makeMockAgent(`
    import readline from 'node:readline';
    process.on('SIGTERM', () => { setTimeout(() => process.exit(0), 120); });
    const rl = readline.createInterface({ input: process.stdin });
    rl.on('line', line => {
      const msg = JSON.parse(line);
      if (msg.method === 'initialize') {
        process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: { protocolVersion: 1, pid: process.pid } }) + '\\n');
      } else if (msg.method === 'session/new') {
        setTimeout(() => {
          process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: { sessionId: 's-' + process.pid } }) + '\\n');
        }, 200);
      }
    });
  `);
  try {
    const exits = [];
    const client = new AcpClient({
      name: 'mock',
      command: process.execPath,
      arguments: [agent.file],
      onExit: err => exits.push(err),
    });
    const first = await client.initialize();
    const firstPid = first.pid;
    client.stop();

    const second = await client.initialize();
    assert.notEqual(second.pid, firstPid);
    // Keep a request in flight while the retired process exits at ~120ms.
    const created = await client.newSession({ cwd: os.tmpdir() });
    assert.equal(created.sessionId, 's-' + second.pid);
    assert.equal(exits.length, 0, 'retired child exit must not trigger onExit for replacement');
    client.stop();
  } finally {
    await agent.cleanup();
  }
});

test('AcpClient supports prompt streaming, server requests, abort cancellation, and request timeouts', async () => {
  const agent = await makeMockAgent(`
    import readline from 'node:readline';
    const rl = readline.createInterface({ input: process.stdin });
    const active = new Map();
    rl.on('line', line => {
      const msg = JSON.parse(line);
      if (msg.id !== undefined && (msg.result !== undefined || msg.error !== undefined)) {
        const waiter = active.get('req-' + msg.id);
        if (waiter) {
          active.delete('req-' + msg.id);
          waiter(msg);
        }
        return;
      }
      if (msg.method === 'initialize') {
        process.stdout.write('non-json banner line\\n');
        process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: { protocolVersion: 1 } }) + '\\n');
      } else if (msg.method === 'session/prompt') {
        const sid = msg.params.sessionId;
        const mode = msg.params.prompt?.[0]?.text;
        if (mode === 'hang') {
          active.set(sid, msg.id);
          process.stdout.write(JSON.stringify({
            jsonrpc: '2.0', method: 'session/update',
            params: { sessionId: sid, update: { sessionUpdate: 'agent_message_chunk', content: { text: 'working' } } },
          }) + '\\n');
          return;
        }
        if (mode === 'perm') {
          active.set('req-99', reply => {
            process.stdout.write(JSON.stringify({
              jsonrpc: '2.0', method: 'session/update',
              params: { sessionId: sid, update: { sessionUpdate: 'agent_message_chunk', content: { text: reply.result?.outcome?.optionId ?? 'err' } } },
            }) + '\\n');
            process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: { stopReason: 'end_turn' } }) + '\\n');
          });
          process.stdout.write(JSON.stringify({
            jsonrpc: '2.0', id: 99, method: 'session/request_permission',
            params: { sessionId: sid, options: [{ optionId: 'allow-1', kind: 'allow_once' }] },
          }) + '\\n');
          return;
        }
      } else if (msg.method === 'session/cancel') {
        const id = active.get(msg.params.sessionId);
        if (id !== undefined) {
          active.delete(msg.params.sessionId);
          process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id, result: { stopReason: 'cancelled' } }) + '\\n');
        }
      } else if (msg.method === 'slow/method') {
        // intentionally never replies
      }
    });
  `);
  try {
    const logs = [];
    const client = new AcpClient({
      name: 'mock',
      command: process.execPath,
      arguments: [agent.file],
      log: line => logs.push(line),
      onRequest: async (method) => {
        if (method === 'session/request_permission') return { outcome: { outcome: 'selected', optionId: 'allow-1' } };
        throw new Error('unsupported');
      },
    });
    await client.initialize();
    assert.ok(logs.some(line => line.includes('non-json banner line')));

    // 1. Server request round-trip + streamed update.
    const updates = [];
    const permResult = await client.prompt({
      sessionId: 's1',
      blocks: [{ type: 'text', text: 'perm' }],
      onUpdate: u => updates.push(u.content?.text),
    });
    assert.equal(permResult.stopReason, 'end_turn');
    assert.deepEqual(updates, ['allow-1']);

    // 2. AbortSignal triggers session/cancel notification cleanly.
    const controller = new AbortController();
    const cancelPromise = client.prompt({
      sessionId: 's2',
      blocks: [{ type: 'text', text: 'hang' }],
      signal: controller.signal,
      onUpdate: () => controller.abort(),
    });
    const cancelled = await cancelPromise;
    assert.equal(cancelled.stopReason, 'cancelled');

    // 3. Pre-aborted signal rejects immediately without sending request.
    const alreadyAborted = new AbortController();
    alreadyAborted.abort(new Error('pre-aborted'));
    await assert.rejects(
      client.prompt({ sessionId: 's3', blocks: [{ type: 'text', text: 'hang' }], signal: alreadyAborted.signal }),
      /pre-aborted/,
    );

    // 4. Request timeout rejects with ACP_TIMEOUT.
    await assert.rejects(
      client.request('slow/method', {}, { timeoutMs: 40 }),
      err => err instanceof AcpError && err.code === 'ACP_TIMEOUT',
    );

    // 5. stop() rejects in-flight request with ACP_STOPPED.
    const inflight = client.request('slow/method', {}, { timeoutMs: 0 });
    client.stop();
    await assert.rejects(inflight, err => err instanceof AcpError && err.code === 'ACP_STOPPED');
  } finally {
    await agent.cleanup();
  }
});

test('AcpClient rejects pending requests with ACP_EXITED when child crashes mid-request', async () => {
  const agent = await makeMockAgent(`
    import readline from 'node:readline';
    const rl = readline.createInterface({ input: process.stdin });
    rl.on('line', line => {
      const msg = JSON.parse(line);
      if (msg.method === 'initialize') {
        process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: { protocolVersion: 1 } }) + '\\n');
      } else if (msg.method === 'boom') {
        process.exit(42);
      }
    });
  `);
  try {
    const client = new AcpClient({ name: 'crash', command: process.execPath, arguments: [agent.file] });
    await client.initialize();
    await assert.rejects(
      client.request('boom', {}),
      err => err instanceof AcpError && err.code === 'ACP_EXITED' && /42/.test(err.message),
    );
    assert.equal(client.running, false);
  } finally {
    await agent.cleanup();
  }
});

// Run against a real, compiled DSH tree or an installation's node_modules.
import assert from 'node:assert/strict';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { registerCodex, CODEX } from '../host/codex.js';

const root = path.resolve(process.argv[2] || 'node_modules');
const fromRuntime = file => import(pathToFileURL(path.join(root, file, 'lib/index.js')));
const source = process.argv.includes('--source');
const { Context } = await fromRuntime(source ? 'vendor/cordis' : '@deepseek-ai/cordis');
const { LlmRuntime } = await fromRuntime(source ? 'packages/llm/llm' : '@deepseek-ai/dsh-llm');
const ctx = new Context();
const signal = AbortSignal.timeout(10_000);
const runtime = await ctx.plugin(LlmRuntime);
let plugin;
try {
  ctx.provide('attachments', {
    async *readFileStream() { yield Buffer.from('x'.repeat(16000)); },
    fileHostPath: () => '/local/notes.md',
  });
  ctx.provide('fs', { processPathFromHostPath: value => value });
  ctx.provide('agents', { get: () => ({ session: { header: { cwd: '/tmp' }, snapshotEvents: () => [] } }) });
  let received;
  ctx.provide('codexBridgeSessions', {
    supportsFiles: true,
    profiles: () => [],
    run: async (input, hooks) => {
      received = input;
      hooks.emit({ type: 'tool', id: 'tool-1', name: 'echo', status: 'completed' });
      hooks.emit({ type: 'text', id: 'a', text: 'done' });
    },
  });
  ctx.provide('connection', { fetch: { register: () => () => {} } });
  plugin = await ctx.plugin({
    name: 'orac-integration',
    inject: ['llm', 'agents', 'codexBridgeSessions', 'connection'],
    apply(child) { registerCodex(child); },
  });
  const config = { provider: CODEX, model: 'codex' };
  const text = 'a'.repeat(12000);
  const options = Object.freeze({ ...config, sessionId: 's', signal, messages: [{
    id: 'm', role: 'user', source: { kind: 'user' }, content: [
      { type: 'text', text },
      { type: 'file', attachment: { name: 'notes.md', attachmentId: 'sha256:' + '2'.repeat(64), bytes: 16000 } },
    ],
  }] });
  const call = await ctx.llm.prepareCall(config, signal);
  const chunks = await Array.fromAsync(call.stream(Object.freeze({ ...options, ...call.config })));
  assert.equal(chunks.at(-1)?.reason?.kind, 'stop', JSON.stringify(chunks.at(-1)));
  assert.ok(chunks.some(chunk => chunk.type === 'text-delta' && chunk.text === 'done'));
  assert.ok(!chunks.some(chunk => chunk.block?.type === 'tool-call'));
  assert.equal(received?.text.length, text.length);
  assert.equal(received?.files?.[0]?.name, 'notes.md');
  assert.equal(received.files[0].text.length, 16000);
  console.log('DSH LLM and Cordis integration passed.');
} finally {
  await plugin?.dispose();
  await runtime.dispose();
}

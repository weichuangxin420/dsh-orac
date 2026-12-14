import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, readdir, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

import { createActivityStore } from '../host/activity.js';

test('ActivityStore records tools and unified diffs, persists across restarts, and prunes orphans', async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'orac-act-'));
  try {
    const store = createActivityStore({ directory: dir });
    store.startTurn('s1', 1, 'antigravity-cli');
    store.recordTool('s1', 1, 'antigravity-cli', {
      id: 't1',
      name: 'Edit file',
      status: 'running',
      path: 'src/index.js',
      command: 'apply patch',
    });
    store.recordTool('s1', 1, 'antigravity-cli', {
      id: 't1',
      name: 'Edit file',
      status: 'completed',
      path: 'src/index.js',
      output: 'patched 1 line',
      diff: { path: 'src/index.js', before: 'const a = 1;\n', after: 'const a = 2;\n' },
    });

    const clear = store.setApproval('s1', 'call-9', { agent: 'Antigravity CLI', name: 'Run command', command: 'npm test' });
    const liveSnap = await store.snapshot('s1');
    assert.equal(liveSnap.active, true);
    assert.equal(liveSnap.approvals['call-9'].command, 'npm test');
    clear();

    await store.finishTurn('s1', 1, 'completed');
    const afterSnap = await store.snapshot('s1');
    assert.equal(afterSnap.active, false);
    assert.deepEqual(afterSnap.approvals, {});
    assert.equal(afterSnap.turns['1'].tools[0].diff.added, 1);
    assert.equal(afterSnap.turns['1'].tools[0].diff.removed, 1);

    // Reload from a brand new store instance after the atomic flush.
    const reloaded = createActivityStore({ directory: dir });
    const diskSnap = await reloaded.snapshot('s1');
    assert.equal(diskSnap.agent, 'antigravity-cli');
    assert.equal(diskSnap.turns['1'].tools.length, 1);
    assert.equal(diskSnap.turns['1'].tools[0].output, 'patched 1 line');
    assert.match(diskSnap.turns['1'].tools[0].diff.text, /\+const a = 2;/);

    // Prune drops sessions not in the valid set.
    const removed = await reloaded.prune(['other-session']);
    assert.equal(removed, 1);
    assert.deepEqual(await readdir(dir), []);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('a cold turn preserves disk history both before and during the first snapshot', async t => {
  const directory = await mkdtemp(path.join(os.tmpdir(), 'orac-cold-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const open = () => createActivityStore({ directory });
  for (const turn of [1, 2, 3]) {
    const store = open();
    const firstRead = turn === 3 ? store.snapshot('s') : null;
    store.recordTool('s', turn, 'codex-bridge', { id: 't' + turn, name: 'edit', status: 'running' });
    if (firstRead) {
      const live = await firstRead;
      assert.equal(live.turns[turn].tools[0].id, 't3');
      assert.equal(live.turns[2].tools[0].id, 't2');
    }
    await store.finishTurn('s', turn);
  }
  const { turns } = await open().snapshot('s');
  assert.deepEqual(Object.values(turns).map(v => v.tools[0].id), ['t1', 't2', 't3']);
});

test('long turns keep every ID and line total, including late completions beyond the detail window', async () => {
  const store = createActivityStore({});
  for (let n = 1; n <= 100; n++) {
    store.recordTool('s', 1, 'codex-bridge', {
      id: String(n), name: 'tool-' + n, status: n === 1 || n === 100 ? 'running' : 'completed',
      output: 'large output', diff: { before: '', after: 'line' },
    });
  }
  const { tools } = (await store.snapshot('s')).turns[1];
  assert.equal(tools.at(-1).name, 'tool-100');
  assert.equal(tools.at(-1).status, 'running');
  assert.equal(tools[0].output, 'large output');
  assert.equal(tools[1].output, undefined);
  assert.equal(tools[1].diff.text, undefined);
  store.recordTool('s', 1, 'codex-bridge', { id: '1', status: 'completed' });
  assert.equal(tools.length, 100);
  assert.equal(tools[0].status, 'completed');
  assert.equal(tools.reduce((n, tool) => n + tool.diff.added, 0), 100);
});

test('compact updates carry only the touched tool and preserve final net file counts', async () => {
  const store = createActivityStore({});
  const changes = { turns: new Map() };
  store.recordTool('s', 1, 'codex-cli', { id: 'old', status: 'completed' });
  const off = store.subscribe('s', change => {
    if (change.toolIds) changes.turns.set(String(change.turn), new Set(change.toolIds));
  });
  store.recordTool('s', 1, 'codex-cli', { id: 'new', status: 'running', command: 'test' });
  store.recordTurnDiff('s', 1, 'diff --git a/f b/f\n--- a/f\n+++ b/f\n@@ -1 +1 @@\n---old\n+++new\n+line');
  const patch = await store.snapshot('s', { compact: true, changes });
  assert.deepEqual(patch.turns[1].tools.map(t => t.id), ['new']);
  assert.equal(patch.turns[1].tools[0].command, undefined);
  assert.deepEqual(patch.turns[1].files, [{ path: 'f', added: 2, removed: 1 }]);
  store.recordTurnDiff('s', 1, '');
  await store.finishTurn('s', 1);
  const bucket = (await store.snapshot('s')).turns[1];
  assert.deepEqual(bucket.files, []);
  assert.ok(bucket.finishedAt >= bucket.startedAt);
  off();
});

test('idle records are bounded, disposal saves pending calls and cold starts stop interrupted tools', async t => {
  const directory = await mkdtemp(path.join(os.tmpdir(), 'orac-dispose-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const store = createActivityStore({ directory });
  store.recordTool('active', 1, 'codex-cli', { id: 'pending', status: 'running' });
  for (let i = 0; i < 25; i++) await store.snapshot('idle-' + i);
  assert.ok(store.size() <= 16);
  assert.equal((await store.snapshot('active')).turns[1].tools.length, 1);
  await store.dispose();
  const cold = await createActivityStore({ directory }).snapshot('active');
  assert.equal(cold.active, false);
  assert.equal(cold.turns[1].status, 'aborted');
  assert.equal(cold.turns[1].tools[0].status, 'stopped');
});

test('older finished turns drop heavy payloads when exceeding the session detail budget while preserving IDs and stats', async t => {
  const directory = await mkdtemp(path.join(os.tmpdir(), 'orac-compact-turns-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const store = createActivityStore({ directory, maxDetailBytes: 12_500 });
  for (let turn = 1; turn <= 10; turn += 1) {
    store.recordTool('s', turn, 'codex-bridge', {
      id: 'tool-' + turn,
      name: 'exec_command',
      status: 'completed',
      command: 'echo turn ' + turn,
      output: 'x'.repeat(2000),
      path: 'src/file.js',
      diff: { path: 'src/file.js', before: 'old\n', after: 'new-' + turn + '\n' },
    });
    await store.finishTurn('s', turn, 'completed');
  }
  const snap = await store.snapshot('s');
  // Oldest turns overflow the 12.5 KiB detail budget and should be compacted.
  for (let turn = 1; turn <= 4; turn += 1) {
    const tool = snap.turns[turn].tools[0];
    assert.equal(tool.id, 'tool-' + turn);
    assert.equal(tool.status, 'completed');
    assert.equal(tool.output, undefined);
    assert.equal(tool.command, undefined);
    assert.equal(tool.diff.text, undefined);
    assert.equal(tool.diff.added, 1);
    assert.equal(tool.diff.removed, 1);
  }
  // Newest turns stay within budget and keep full details.
  for (let turn = 6; turn <= 10; turn += 1) {
    const tool = snap.turns[turn].tools[0];
    assert.equal(tool.output.length, 2000);
    assert.equal(tool.command, 'echo turn ' + turn);
    assert.match(tool.diff.text, /new-/);
  }
});

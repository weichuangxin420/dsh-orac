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

    store.finishTurn('s1', 1, 'completed');
    const afterSnap = await store.snapshot('s1');
    assert.equal(afterSnap.active, false);
    assert.deepEqual(afterSnap.approvals, {});
    assert.equal(afterSnap.turns['1'].tools[0].diff.added, 1);
    assert.equal(afterSnap.turns['1'].tools[0].diff.removed, 1);

    // Wait briefly for atomic flush, then reload from a brand new store instance.
    await new Promise(resolve => setTimeout(resolve, 40));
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

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, readdir, readFile, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

import { PluginStore } from '../host/store.js';

test('PluginStore coalesces concurrent saves without losing later mutations', async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'orac-store-'));
  try {
    const store = await PluginStore.load(dir);

    store.remember('m1', { mcodeSessionId: 'm1', dshSessionId: 'd1', importedTurns: 1 });
    const first = store.save();
    // Mutate while the first write is still in flight.
    store.remember('m2', { mcodeSessionId: 'm2', dshSessionId: 'd2', importedTurns: 2 });
    store.catalog = { models: [{ id: 'minimax/M4', name: 'M4' }], currentModelId: 'minimax/M4', fetchedAt: 12345 };
    const second = store.save();
    // Another mutation before the queued follow-up write runs.
    store.remember('m3', { mcodeSessionId: 'm3', dshSessionId: 'd3', importedTurns: 3 });
    const third = store.save();

    await Promise.all([first, second, third]);

    const reloaded = await PluginStore.load(dir);
    assert.equal(reloaded.mirrorOf('m1')?.dshSessionId, 'd1');
    assert.equal(reloaded.mirrorOf('m2')?.dshSessionId, 'd2');
    assert.equal(reloaded.mirrorOf('m3')?.dshSessionId, 'd3');
    assert.equal(reloaded.catalog?.currentModelId, 'minimax/M4');

    const files = await readdir(dir);
    assert.deepEqual(files, ['state.json'], 'no temporary files left behind');

    // Forget also persists cleanly.
    reloaded.forget('m2');
    await reloaded.save();
    const raw = JSON.parse(await readFile(path.join(dir, 'state.json'), 'utf8'));
    assert.equal(raw.mirrors.m2, undefined);
    assert.equal(raw.mirrors.m3.dshSessionId, 'd3');
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('PluginStore recovers cleanly from corrupt JSON on load', async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'orac-store-corrupt-'));
  try {
    await writeFile(path.join(dir, 'state.json'), '{not valid json', 'utf8');
    const store = await PluginStore.load(dir);
    assert.deepEqual(store.mirrors, {});
    assert.equal(store.catalog, null);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

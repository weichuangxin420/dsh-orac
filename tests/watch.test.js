import assert from 'node:assert/strict';
import test from 'node:test';
import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';

import { watchSessionStore } from '../host/watch.js';

/** Wait until `check()` is true or the deadline passes; returns the elapsed wait. */
async function until(check, timeoutMs = 2000) {
  const started = Date.now();
  while (Date.now() - started < timeoutMs) {
    if (check()) return;
    await delay(25);
  }
}

const root = () => mkdtempSync(join(tmpdir(), 'dsh-orac-watch-'));

test('settles a burst of relevant writes into one callback', async () => {
  const dir = root();
  const calls = [];
  // Build the tree first: a recursive watcher only reports changes made after
  // it is armed, and arming is asynchronous.
  const session = join(dir, '2026', '12', '12', 'session_x');
  mkdirSync(session, { recursive: true });
  const handle = watchSessionStore(dir, () => calls.push(Date.now()), { debounceMs: 120 });
  assert.equal(handle.active, true);
  try {
    await delay(150);
    writeFileSync(join(session, 'manifest.json'), '{}');
    writeFileSync(join(session, 'messages.jsonl'), '{}\n');
    await until(() => calls.length >= 1);
    await delay(200); // a second callback would land inside the debounce window
    assert.equal(calls.length, 1);
  } finally {
    handle.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('ignores files a mirror pass never reads', async () => {
  const dir = root();
  const calls = [];
  const handle = watchSessionStore(dir, () => calls.push(1), { debounceMs: 80 });
  try {
    writeFileSync(join(dir, 'llm-call.json'), '{}');
    writeFileSync(join(dir, 'noise.log'), 'x');
    await delay(400);
    assert.equal(calls.length, 0);
  } finally {
    handle.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('close stops further callbacks', async () => {
  const dir = root();
  const calls = [];
  const handle = watchSessionStore(dir, () => calls.push(1), { debounceMs: 60 });
  handle.close();
  writeFileSync(join(dir, 'messages.jsonl'), '{}\n');
  await delay(400);
  assert.equal(calls.length, 0);
  rmSync(dir, { recursive: true, force: true });
});

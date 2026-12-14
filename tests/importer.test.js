import assert from 'node:assert/strict';
import { mkdir, mkdtemp, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';

import { mirrorSessions } from '../host/importer.js';

function encode(id) {
  return Buffer.from(id, 'utf8').toString('base64').replace(/=+$/u, '');
}

/** Write one MiniMax Code session directory holding the given rows. */
async function storeSession(root, sessionId, rows) {
  const directory = path.join(root, '2026', '12', '12', '10-00-00-000-session_' + encode(sessionId));
  await mkdir(directory, { recursive: true });
  await writeFile(path.join(directory, 'messages.jsonl'), rows.map((row) => JSON.stringify(row)).join('\n') + '\n');
  await writeFile(path.join(directory, 'manifest.json'), JSON.stringify({ sessionId }));
}

const userRow = (text) => ({ message: { role: 'user', content: [{ type: 'text', text }] } });
const assistantRow = (text) => ({ message: { role: 'assistant', content: [{ type: 'text', text }] } });

function fakeServices() {
  const sessions = new Map();
  const attached = [];
  let counter = 0;
  const persistence = {
    async list() {
      return [...sessions.values()].map((record) => ({ header: record.header }));
    },
    async create(header) {
      if (sessions.has(header.id)) throw new Error('duplicate session');
      const record = { header, events: [] };
      sessions.set(header.id, record);
      return {
        id: header.id,
        header,
        async append(batch) { record.events.push(...batch); },
        async flush() {},
        async close() {},
      };
    },
    async open(id, access) {
      const record = sessions.get(id);
      if (record === undefined) throw new Error('unknown session ' + id);
      return {
        id,
        header: record.header,
        access,
        async read() { return { eventState: 'detached', events: [...record.events] }; },
        async append(batch) { record.events.push(...batch); },
        async flush() {},
        async close() {},
      };
    },
  };
  const workspaces = {
    async resolveByPath(directory) {
      if (directory !== '/w') return undefined;
      return { attachSession: async (id) => { attached.push(id); } };
    },
  };
  const store = {
    mirrors: {},
    mirrorOf(id) { return this.mirrors[id]; },
    remember(id, record) { this.mirrors[id] = record; },
    forget(id) { delete this.mirrors[id]; },
  };
  return {
    sessions,
    attached,
    store,
    services: { persistence, workspaces, store },
    nextId: () => 'dsh-' + String(++counter),
  };
}

function acpWith(sessions) {
  return {
    initialize: async () => ({ agentInfo: { name: 'minimax-code' } }),
    listSessions: async () => ({ sessions }),
  };
}

test('mirrorSessions imports a conversation into the workspace that owns its cwd', async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'mcode-mirror-'));
  await storeSession(root, 'mvs_one', [userRow('hello'), assistantRow('hi there')]);
  const fixture = fakeServices();
  const result = await mirrorSessions({
    acp: acpWith([{ sessionId: 'mvs_one', cwd: '/w', updatedAt: 'x' }]),
    persistence: fixture.services.persistence,
    workspaces: fixture.services.workspaces,
    store: fixture.store,
    sessionRoot: root,
    provider: 'minimax-code',
    modelId: 'minimax/MiniMax-M4',
  });
  assert.equal(result.imported.length, 1);
  assert.deepEqual(result.failed, []);
  assert.equal(fixture.attached.length, 1);
  const record = fixture.sessions.get(result.imported[0]);
  assert.equal(record.header.cwd, '/w');
  assert.equal(record.header.version, 4);
  const types = record.events.map((event) => event.type);
  assert.ok(types.includes('user/message'));
  assert.ok(types.includes('assistant/message'));
  assert.equal(types.at(-1), 'model/selection');
  assert.equal(types.at(-2), 'session/title');
  record.events.forEach((event, index) => assert.equal(event.seq, index));
  assert.equal(fixture.store.mirrorOf('mvs_one').dshSessionId, result.imported[0]);
});

test('mirrorSessions skips conversations outside every workspace', async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'mcode-mirror-'));
  await storeSession(root, 'mvs_out', [userRow('hello'), assistantRow('hi')]);
  const fixture = fakeServices();
  const result = await mirrorSessions({
    acp: acpWith([{ sessionId: 'mvs_out', cwd: '/elsewhere' }]),
    persistence: fixture.services.persistence,
    workspaces: fixture.services.workspaces,
    store: fixture.store,
    sessionRoot: root,
    provider: 'minimax-code',
    modelId: 'm',
  });
  assert.deepEqual(result.imported, []);
  assert.equal(result.skipped, 1);
});

test('mirrorSessions holds back a conversation whose last turn has no reply', async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'mcode-mirror-'));
  await storeSession(root, 'mvs_partial', [userRow('only question')]);
  const fixture = fakeServices();
  const result = await mirrorSessions({
    acp: acpWith([{ sessionId: 'mvs_partial', cwd: '/w' }]),
    persistence: fixture.services.persistence,
    workspaces: fixture.services.workspaces,
    store: fixture.store,
    sessionRoot: root,
    provider: 'minimax-code',
    modelId: 'm',
  });
  assert.deepEqual(result.imported, []);
  assert.equal(result.skipped, 1);
});

test('mirrorSessions is idempotent and appends only new turns', async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'mcode-mirror-'));
  await storeSession(root, 'mvs_grow', [userRow('one'), assistantRow('a')]);
  const fixture = fakeServices();
  const options = {
    acp: acpWith([{ sessionId: 'mvs_grow', cwd: '/w' }]),
    persistence: fixture.services.persistence,
    workspaces: fixture.services.workspaces,
    store: fixture.store,
    sessionRoot: root,
    provider: 'minimax-code',
    modelId: 'm',
  };
  const first = await mirrorSessions(options);
  const sessionId = first.imported[0];
  const before = fixture.sessions.get(sessionId).events.length;

  await mirrorSessions(options);
  assert.equal(fixture.sessions.get(sessionId).events.length, before, 'second pass must not append');

  await storeSession(root, 'mvs_grow', [
    userRow('one'), assistantRow('a'), userRow('two'), assistantRow('b'),
  ]);
  // The test fixture rewrites the same directory; a fresh id keeps both turns.
  const second = await mirrorSessions(options);
  assert.deepEqual(second.updated, [sessionId]);
  const events = fixture.sessions.get(sessionId).events;
  assert.equal(events.filter((event) => event.type === 'turn/start').length, 2);
  events.forEach((event, index) => assert.equal(event.seq, index));
  assert.equal(events.filter((event) => event.type === 'session/title').length, 1);
});

test('mirrorSessions reports a per-session failure without stopping the pass', async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'mcode-mirror-'));
  await storeSession(root, 'mvs_ok', [userRow('one'), assistantRow('a')]);
  await storeSession(root, 'mvs_bad', [userRow('two'), assistantRow('b')]);
  const fixture = fakeServices();
  const originalCreate = fixture.services.persistence.create.bind(fixture.services.persistence);
  let calls = 0;
  fixture.services.persistence.create = async (header) => {
    calls += 1;
    if (calls === 1) throw new Error('disk full');
    return originalCreate(header);
  };
  const result = await mirrorSessions({
    acp: acpWith([{ sessionId: 'mvs_bad', cwd: '/w' }, { sessionId: 'mvs_ok', cwd: '/w' }]),
    persistence: fixture.services.persistence,
    workspaces: fixture.services.workspaces,
    store: fixture.store,
    sessionRoot: root,
    provider: 'minimax-code',
    modelId: 'm',
  });
  assert.equal(result.failed.length, 1);
  assert.equal(result.failed[0].sessionId, 'mvs_bad');
  assert.equal(result.imported.length, 1);
});

test('mirrorSessions honours the busy predicate', async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'mcode-mirror-'));
  await storeSession(root, 'mvs_busy', [userRow('one'), assistantRow('a')]);
  const fixture = fakeServices();
  const result = await mirrorSessions({
    acp: acpWith([{ sessionId: 'mvs_busy', cwd: '/w' }]),
    persistence: fixture.services.persistence,
    workspaces: fixture.services.workspaces,
    store: fixture.store,
    sessionRoot: root,
    provider: 'minimax-code',
    modelId: 'm',
    busy: () => true,
  });
  assert.deepEqual(result.imported, []);
  assert.equal(result.skipped, 1);
});

test('mirrorSessions skips re-reading unchanged mirrored transcripts via file stat cache', async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'mcode-stat-skip-'));
  await storeSession(root, 'mvs_cached', [userRow('hello'), assistantRow('world')]);
  const fixture = fakeServices();
  let openCalls = 0;
  const origOpen = fixture.services.persistence.open.bind(fixture.services.persistence);
  fixture.services.persistence.open = async (...args) => {
    openCalls += 1;
    return origOpen(...args);
  };
  const options = {
    acp: acpWith([{ sessionId: 'mvs_cached', cwd: '/w' }]),
    persistence: fixture.services.persistence,
    workspaces: fixture.services.workspaces,
    store: fixture.store,
    sessionRoot: root,
    provider: 'minimax-code',
    modelId: 'minimax/MiniMax-M4',
  };
  const first = await mirrorSessions(options);
  assert.equal(first.imported.length, 1);
  const mirror = fixture.store.mirrorOf('mvs_cached');
  assert.ok(Number.isFinite(mirror.fileMtimeMs) && mirror.fileSize > 0);
  // Second pass with unchanged transcript must skip without opening the stored DSH session.
  const second = await mirrorSessions(options);
  assert.equal(second.skipped, 1);
  assert.equal(openCalls, 0);
});

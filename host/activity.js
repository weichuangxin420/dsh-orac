/**
 * Structured per-session tool activity and pending approval store for ORAC.
 *
 * Keeps non-executable tool cards and code-change diffs outside DSH's V4 session
 * event log (avoiding unknown-event admission errors and duplicate tool execution)
 * while persisting bounded turn history on disk so cards survive DSH restarts.
 */

import { createHash, randomUUID } from 'node:crypto';
import { mkdir, readdir, readFile, rename, rm, writeFile } from 'node:fs/promises';
import path from 'node:path';

import { unifiedDiff } from './diff.js';

const MAX_TURNS = 40;
const MAX_TOOLS_PER_TURN = 80;
const MAX_OUTPUT_CHARS = 4000;
const MAX_COMMAND_CHARS = 1000;

function clip(value, max) {
  if (typeof value !== 'string') return undefined;
  const trimmed = value.trim();
  if (!trimmed) return undefined;
  return trimmed.length > max ? trimmed.slice(0, max) + '\n…' : trimmed;
}

export function createActivityStore({ directory }) {
  /** sessionId -> { agent, turns: { [turn]: { status, tools: [] } }, loaded: true } */
  const cache = new Map();
  /** sessionId -> Map<callId, approvalDetail> */
  const approvals = new Map();
  /** sessionId -> Set<number> active turn numbers */
  const activeTurns = new Map();
  /** sessionId -> { writing, pending } */
  const writers = new Map();
  /** sessionId -> Set<() => void> live change subscribers (for SSE push) */
  const subscribers = new Map();

  function emitChange(sessionId) {
    const set = subscribers.get(sessionId);
    if (!set) return;
    for (const fn of [...set]) {
      try { fn(); } catch { /* listener errors must not break activity tracking */ }
    }
  }

  function emitAll() {
    for (const sessionId of [...subscribers.keys()]) emitChange(sessionId);
  }

  function subscribe(sessionId, listener) {
    if (!sessionId || typeof listener !== 'function') return () => {};
    let set = subscribers.get(sessionId);
    if (!set) { set = new Set(); subscribers.set(sessionId, set); }
    set.add(listener);
    return () => {
      set.delete(listener);
      if (set.size === 0) subscribers.delete(sessionId);
    };
  }

  const fileOf = (sessionId) => path.join(directory, createHash('sha256').update(sessionId).digest('hex') + '.json');

  async function ensureLoaded(sessionId) {
    let record = cache.get(sessionId);
    if (record) return record;
    record = { sessionId, agent: null, turns: {} };
    if (directory) {
      try {
        const parsed = JSON.parse(await readFile(fileOf(sessionId), 'utf8'));
        if (parsed && typeof parsed === 'object') {
          if (typeof parsed.agent === 'string') record.agent = parsed.agent;
          if (parsed.turns && typeof parsed.turns === 'object') record.turns = parsed.turns;
        }
      } catch {
        // Fresh session or unreadable file starts empty.
      }
    }
    cache.set(sessionId, record);
    return record;
  }

  function flush(sessionId) {
    if (!directory) return Promise.resolve();
    const record = cache.get(sessionId);
    if (!record) return Promise.resolve();
    let state = writers.get(sessionId);
    if (!state) {
      state = { writing: null, pending: null };
      writers.set(sessionId, state);
    }
    if (state.writing !== null) {
      if (state.pending === null) {
        state.pending = state.writing.then(() => {
          state.pending = null;
          return flush(sessionId);
        });
      }
      return state.pending;
    }
    const payload = JSON.stringify({ sessionId, agent: record.agent, turns: record.turns });
    const file = fileOf(sessionId);
    const run = (async () => {
      const temp = file + '.' + randomUUID() + '.tmp';
      try {
        await mkdir(directory, { recursive: true, mode: 0o700 });
        await writeFile(temp, payload, { mode: 0o600, flag: 'wx' });
        await rename(temp, file);
      } catch {
        // Activity persistence must never fail a live conversation.
      } finally {
        await rm(temp, { force: true }).catch(() => {});
        if (state.writing === run) state.writing = null;
      }
    })();
    state.writing = run;
    return run;
  }

  function pruneTurns(record) {
    const keys = Object.keys(record.turns).map(Number).filter(Number.isFinite).sort((a, b) => a - b);
    while (keys.length > MAX_TURNS) {
      const oldest = keys.shift();
      delete record.turns[String(oldest)];
    }
  }

  function startTurn(sessionId, turn, agent) {
    const key = String(turn);
    let record = cache.get(sessionId);
    if (!record) {
      record = { sessionId, agent: agent ?? null, turns: {} };
      cache.set(sessionId, record);
    } else if (agent) {
      record.agent = agent;
    }
    if (!record.turns[key]) record.turns[key] = { status: 'running', tools: [] };
    else record.turns[key].status = 'running';
    let set = activeTurns.get(sessionId);
    if (!set) { set = new Set(); activeTurns.set(sessionId, set); }
    set.add(turn);
    pruneTurns(record);
    emitChange(sessionId);
  }

  function finishTurn(sessionId, turn, status = 'completed') {
    const set = activeTurns.get(sessionId);
    set?.delete(turn);
    if (set?.size === 0) activeTurns.delete(sessionId);
    const record = cache.get(sessionId);
    const entry = record?.turns[String(turn)];
    if (!entry) {
      emitChange(sessionId);
      return;
    }
    entry.status = status;
    // Freeze any tool left running when the turn ended/aborted.
    for (const tool of entry.tools) {
      if (tool.status === 'running' || tool.status === 'approval') {
        tool.status = status === 'aborted' ? 'stopped' : status === 'error' ? 'failed' : 'completed';
        tool.finishedAt ??= Date.now();
      }
    }
    if (entry.tools.length > 0) void flush(sessionId);
    emitChange(sessionId);
  }

  function recordTool(sessionId, turn, agent, tool) {
    if (!sessionId || !Number.isFinite(turn)) return;
    startTurn(sessionId, turn, agent);
    const record = cache.get(sessionId);
    const bucket = record.turns[String(turn)];
    const id = typeof tool.id === 'string' && tool.id ? tool.id : `tool-${bucket.tools.length + 1}`;
    let entry = bucket.tools.find(item => item.id === id);
    if (!entry) {
      if (bucket.tools.length >= MAX_TOOLS_PER_TURN) return;
      entry = {
        id,
        name: tool.name || 'Tool',
        status: tool.status || 'running',
        startedAt: Date.now(),
      };
      bucket.tools.push(entry);
    }
    if (tool.name) entry.name = tool.name;
    if (tool.kind) entry.kind = tool.kind;
    if (tool.status) entry.status = tool.status;
    if (tool.command) entry.command = clip(tool.command, MAX_COMMAND_CHARS);
    if (tool.path) entry.path = String(tool.path);
    if (tool.output) entry.output = clip(tool.output, MAX_OUTPUT_CHARS);
    if (tool.diff) {
      const computed = typeof tool.diff.text === 'string'
        ? tool.diff
        : unifiedDiff(tool.diff.before, tool.diff.after, { path: tool.diff.path || tool.path });
      if (computed) {
        entry.diff = {
          path: computed.path || tool.path || '',
          text: computed.text,
          added: computed.added,
          removed: computed.removed,
          truncated: Boolean(computed.truncated),
        };
      }
    }
    if (['completed', 'failed', 'declined', 'stopped'].includes(entry.status)) {
      entry.finishedAt = Date.now();
    }
    void flush(sessionId);
    emitChange(sessionId);
  }

  function setApproval(sessionId, callId, detail) {
    if (!sessionId || !callId) return () => {};
    let map = approvals.get(sessionId);
    if (!map) { map = new Map(); approvals.set(sessionId, map); }
    map.set(callId, detail);
    emitChange(sessionId);
    return () => {
      const current = approvals.get(sessionId);
      if (current?.get(callId) === detail) {
        current.delete(callId);
        if (current.size === 0) approvals.delete(sessionId);
        emitChange(sessionId);
      }
    };
  }

  async function snapshot(sessionId) {
    const record = await ensureLoaded(sessionId);
    const pending = approvals.get(sessionId);
    const activeSet = activeTurns.get(sessionId);
    const currentTurn = activeSet?.size ? Math.max(...activeSet) : null;
    return {
      sessionId,
      agent: record.agent,
      active: (activeSet?.size ?? 0) > 0,
      currentTurn,
      turns: record.turns,
      approvals: pending ? Object.fromEntries(pending) : {},
    };
  }

  async function removeSession(sessionId) {
    cache.delete(sessionId);
    approvals.delete(sessionId);
    activeTurns.delete(sessionId);
    if (directory) await rm(fileOf(sessionId), { force: true }).catch(() => {});
  }

  async function prune(validSessionIds) {
    if (!directory) return 0;
    const keep = new Set(Array.from(validSessionIds, id => createHash('sha256').update(id).digest('hex') + '.json'));
    let removed = 0;
    try {
      for (const file of await readdir(directory)) {
        if (!file.endsWith('.json') || keep.has(file)) continue;
        await rm(path.join(directory, file), { force: true }).catch(() => {});
        removed += 1;
      }
    } catch {
      // Directory may not exist yet.
    }
    return removed;
  }

  return {
    startTurn,
    finishTurn,
    recordTool,
    setApproval,
    subscribe,
    notify: emitChange,
    notifyAll: emitAll,
    snapshot,
    removeSession,
    prune,
  };
}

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

import { turnFileStats, unifiedDiff } from './diff.js';

const MAX_TURNS = 40;
const MAX_TOOL_DETAILS = 80;
const MAX_OUTPUT_CHARS = 4000;
const MAX_COMMAND_CHARS = 1000;
const MAX_SESSION_DETAIL_BYTES = 1_024 * 1024;
const SAVE_DEBOUNCE_MS = 2_000;

function clip(value, max) {
  if (typeof value !== 'string') return undefined;
  const trimmed = value.trim();
  if (!trimmed) return undefined;
  return trimmed.length > max ? trimmed.slice(0, max) + '\n…' : trimmed;
}

// Detail bodies are fetched only when opened. Only changed tool IDs are
// serialized in a delta. A missing turn is removed by the turnKeys list.
function compactTurns(turns, changes, files) {
  const result = {};
  for (const key of changes?.keys() ?? Object.keys(turns)) {
    const bucket = turns[key];
    if (!bucket) continue;
    const ids = changes?.get(key);
    const tools = ids ? bucket.tools.filter(tool => ids.has(tool.id)) : bucket.tools;
    result[key] = { ...bucket, files: files && !files.has(key) ? undefined : bucket.files, tools: tools.map(({ output, command, diff, ...tool }) => ({
      ...tool,
      ...(diff && { diff: { ...diff, text: undefined } }),
      ...(output || command || diff?.text ? { hasDetails: true } : {}),
    })) };
  }
  return result;
}

export function createActivityStore({ directory, maxDetailBytes = MAX_SESSION_DETAIL_BYTES }) {
  /** One shared record per session, including while its disk history is loading. */
  const cache = new Map();
  let lastFailure = null;
  /** sessionId -> Map<callId, approvalDetail> */
  const approvals = new Map();
  /** sessionId -> Set<number> active turn numbers */
  const activeTurns = new Map();
  /** sessionId -> { writing, pending } */
  const writers = new Map();
  const dirty = new Map();
  /** Cached JSON for immutable finished turns to avoid re-stringifying all history every checkpoint. */
  const turnJsonCache = new WeakMap();

  function toolDetailChars(tool) {
    return (tool?.command?.length ?? 0) + (tool?.output?.length ?? 0) + (tool?.diff?.text?.length ?? 0);
  }

  function serializeRecord(record) {
    const parts = [];
    for (const [key, bucket] of Object.entries(record.turns)) {
      let encoded = bucket?.status !== 'running' ? turnJsonCache.get(bucket) : undefined;
      if (encoded === undefined) {
        encoded = JSON.stringify(bucket);
        if (bucket && bucket.status !== 'running') turnJsonCache.set(bucket, encoded);
      }
      parts.push(JSON.stringify(key) + ':' + encoded);
    }
    return `{"sessionId":${JSON.stringify(record.sessionId)},"agent":${JSON.stringify(record.agent)},"turns":{${parts.join(',')}}}`;
  }

  function trimCache() {
    if (!directory || cache.size <= 16) return;
    for (const [id, record] of cache) {
      if (activeTurns.has(id) || approvals.has(id) || subscribers.has(id)
        || dirty.has(id) || writers.has(id) || record.unsaved || record.loading) continue;
      cache.delete(id);
      if (cache.size <= 16) break;
    }
  }

  function scheduleSave(id) {
    if (!directory || dirty.has(id)) return;
    const timer = setTimeout(() => { void flush(id); }, SAVE_DEBOUNCE_MS);
    timer.unref?.();
    dirty.set(id, timer);
  }

  function cancelSave(id) {
    clearTimeout(dirty.get(id));
    dirty.delete(id);
  }
  /** Live change subscribers, optionally filtered by Codex host alias. */
  const subscribers = new Map();

  function emitChange(sessionId, detail) {
    const set = subscribers.get(sessionId);
    if (!set) return;
    for (const fn of [...set]) {
      try { fn(detail); } catch { /* listener errors must not break activity tracking */ }
    }
  }

  function emitAll(detail) {
    for (const sessionId of [...subscribers.keys()]) emitChange(sessionId, detail);
  }

  function subscribe(sessionId, listener) {
    if (!sessionId || typeof listener !== 'function') return () => {};
    let set = subscribers.get(sessionId);
    if (!set) { set = new Set(); subscribers.set(sessionId, set); }
    set.add(listener);
    return () => {
      set.delete(listener);
      if (!set.size) subscribers.delete(sessionId);
      trimCache();
    };
  }

  const fileOf = (sessionId) => path.join(directory, createHash('sha256').update(sessionId).digest('hex') + '.json');

  function sessionRecord(sessionId) {
    let record = cache.get(sessionId);
    if (record) {
      cache.delete(sessionId);
      cache.set(sessionId, record);
      return record;
    }
    record = { sessionId, agent: null, turns: {} };
    cache.set(sessionId, record);
    if (directory) {
      record.loading = true;
      record.ready = loadHistory(record).finally(() => { record.loading = false; trimCache(); });
    }
    return record;
  }

  async function loadHistory(record) {
    try {
      const saved = JSON.parse(await readFile(fileOf(record.sessionId), 'utf8'));
      if (!record.agent && typeof saved?.agent === 'string') record.agent = saved.agent;
      for (const [key, turn] of Object.entries(saved?.turns ?? {})) {
        if (!/^\d+$/.test(key) || !Array.isArray(turn?.tools)) continue;
        const live = record.turns[key];
        if (!live) {
          // A mid-turn checkpoint from a previous process has no live child.
          if (turn.status === 'running') {
            turn.status = 'aborted';
            for (const tool of turn.tools) {
              if (['running', 'queued', 'approval'].includes(tool.status)) tool.status = 'stopped';
            }
          }
          record.turns[key] = turn;
        }
        else {
          // A turn may already be receiving events while the file is read.
          const ids = new Set(live.tools.map(tool => tool.id));
          live.tools = [...turn.tools.filter(tool => !ids.has(tool.id)), ...live.tools];
        }
      }
      pruneTurns(record);
    } catch {
      // Fresh session or unreadable history. Keep any live events.
    }
  }

  function flush(sessionId) {
    cancelSave(sessionId);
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
    const file = fileOf(sessionId);
    const run = (async () => {
      const temp = file + '.' + randomUUID() + '.tmp';
      try {
        await record.ready;
        if (cache.get(sessionId) !== record) return;
        const payload = serializeRecord(record);
        await mkdir(directory, { recursive: true, mode: 0o700 });
        await writeFile(temp, payload, { mode: 0o600, flag: 'wx' });
        if (cache.get(sessionId) === record) await rename(temp, file);
        record.unsaved = false;
      } catch {
        record.unsaved = true;
        // Activity persistence must never fail a live conversation.
      } finally {
        await rm(temp, { force: true }).catch(() => {});
        if (state.writing === run) state.writing = null;
        if (!state.pending) {
          writers.delete(sessionId);
          trimCache();
        }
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
    // Keep full command/output/diff payloads for active turns and the newest finished turns
    // within the session detail budget; compact older finished turns while preserving IDs/stats.
    const active = activeTurns.get(record.sessionId);
    let budget = maxDetailBytes;
    for (let i = keys.length - 1; i >= 0; i -= 1) {
      const turnNo = keys[i];
      const bucket = record.turns[String(turnNo)];
      if (!bucket || !Array.isArray(bucket.tools)) continue;
      let turnChars = 0;
      for (const tool of bucket.tools) turnChars += toolDetailChars(tool);
      const isActive = active?.has(turnNo) || bucket.status === 'running';
      if (isActive) {
        budget = Math.max(0, budget - turnChars);
        continue;
      }
      if (turnChars <= budget) {
        budget -= turnChars;
        continue;
      }
      let mutated = false;
      for (const tool of bucket.tools) {
        if (toolDetailChars(tool) > 0) {
          compactTool(tool);
          mutated = true;
        }
      }
      if (mutated) turnJsonCache.delete(bucket);
    }
  }

  function startTurn(sessionId, turn, agent) {
    const key = String(turn);
    const record = sessionRecord(sessionId);
    if (agent) record.agent = agent;
    if (activeTurns.get(sessionId)?.has(turn)) return;
    record.turns[key] ??= { tools: [] };
    turnJsonCache.delete(record.turns[key]);
    Object.assign(record.turns[key], { status: 'running', startedAt: Date.now() });
    delete record.turns[key].finishedAt;
    let set = activeTurns.get(sessionId);
    if (!set) { set = new Set(); activeTurns.set(sessionId, set); }
    set.add(turn);
    pruneTurns(record);
    emitChange(sessionId, { turn, meta: true });
  }

  function finishTurn(sessionId, turn, status = 'completed', code) {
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
    turnJsonCache.delete(entry);
    if (status === 'error') lastFailure = { agent: record.agent, at: Date.now(), code };
    entry.finishedAt = Date.now();
    const toolIds = [];
    // Freeze any tool left running when the turn ended/aborted.
    for (const [index, tool] of entry.tools.entries()) {
      if (['running', 'approval', 'queued'].includes(tool.status)) {
        tool.status = status === 'error' ? 'failed'
          : status === 'aborted' || tool.status !== 'running' ? 'stopped' : 'completed';
        tool.finishedAt ??= entry.finishedAt;
        toolIds.push(tool.id);
      }
      if (index < entry.tools.length - MAX_TOOL_DETAILS) compactTool(tool);
    }
    pruneTurns(record);
    emitChange(sessionId, { turn, toolIds, meta: true });
    if (entry.tools.length || entry.files) return flush(sessionId);
  }

  // Keep IDs and counts for the entire turn, including late status updates.
  // Only the newest calls and unfinished calls need their full payloads.
  function compactTool(tool) {
    if (tool?.finishedAt == null) return;
    delete tool.command;
    delete tool.output;
    if (tool.diff) delete tool.diff.text;
  }

  function recordTool(sessionId, turn, agent, tool) {
    if (!sessionId || !Number.isFinite(turn)) return;
    if (!activeTurns.get(sessionId)?.has(turn)) startTurn(sessionId, turn, agent);
    const record = cache.get(sessionId);
    const bucket = record.turns[String(turn)];
    turnJsonCache.delete(bucket);
    const id = typeof tool.id === 'string' && tool.id ? tool.id : `tool-${bucket.tools.length + 1}`;
    const index = bucket.tools.findIndex(item => item.id === id);
    const toolIds = [id];
    let entry = bucket.tools[index];
    if (!entry) {
      const old = bucket.tools[bucket.tools.length - MAX_TOOL_DETAILS];
      if (old?.finishedAt != null) { compactTool(old); toolIds.push(old.id); }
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
          ...(computed.files && { files: computed.files }),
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
      if (index >= 0 && index < bucket.tools.length - MAX_TOOL_DETAILS) compactTool(entry);
    } else {
      delete entry.finishedAt;
    }
    entry.version = (entry.version ?? 0) + 1;
    scheduleSave(sessionId);
    emitChange(sessionId, { turn, toolIds });
  }

  function setApproval(sessionId, callId, detail) {
    if (!sessionId || !callId) return () => {};
    let map = approvals.get(sessionId);
    if (!map) { map = new Map(); approvals.set(sessionId, map); }
    map.set(callId, detail);
    emitChange(sessionId, { approvals: true });
    return () => {
      const current = approvals.get(sessionId);
      if (current?.get(callId) === detail) {
        current.delete(callId);
        if (current.size === 0) approvals.delete(sessionId);
        emitChange(sessionId, { approvals: true });
      }
    };
  }

  async function snapshot(sessionId, { compact = false, changes } = {}) {
    const record = sessionRecord(sessionId);
    await record.ready;
    const pending = approvals.get(sessionId);
    const activeSet = activeTurns.get(sessionId);
    const currentTurn = activeSet?.size ? Math.max(...activeSet) : null;
    return {
      sessionId,
      agent: record.agent,
      active: (activeSet?.size ?? 0) > 0,
      currentTurn,
      turns: compact ? compactTurns(record.turns, changes?.turns, changes?.files) : record.turns,
      ...(changes ? { turnKeys: Object.keys(record.turns) } : {}),
      ...(!changes || changes.approvals ? { approvals: pending ? Object.fromEntries(pending) : {} } : {}),
    };
  }

  async function removeSession(sessionId) {
    cancelSave(sessionId);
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
    recordTurnDiff(sessionId, turn, patch) {
      const bucket = cache.get(sessionId)?.turns[turn];
      if (!bucket) return;
      bucket.files = turnFileStats(patch) ?? null;
      turnJsonCache.delete(bucket);
      scheduleSave(sessionId);
      emitChange(sessionId, { turn, files: true });
    },
    setApproval,
    subscribe,
    notify: emitChange,
    notifyAll: emitAll,
    snapshot,
    removeSession,
    size: () => cache.size,
    lastFailure: () => lastFailure,
    dispose: () => Promise.all([...new Set([...dirty.keys(), ...writers.keys()])].map(flush)),
    prune,
  };
}

/**
 * Mirror MiniMax Code conversations into native DSH sessions.
 *
 * Each `mcode` session becomes one stored DSH session under the workspace that
 * owns its directory, so it opens like any other conversation. The transcript
 * comes from MiniMax Code's own store; re-running a sync appends only turns
 * that are not stored yet, because DSH session logs are append-only.
 */

import { indexSessions, readTranscript, statTranscript, turnsFromRows } from './session-store.js';
import { modelSelectionEvent, renderTurns, titleEvent, titleFor } from './turns.js';

const MAX_TURNS_PER_SYNC = 400;

/**
 * Mirror every eligible MiniMax Code session.
 *
 * @param {object} options
 * @param {import('./acp.js').AcpClient} options.acp
 * @param {any} options.persistence `ctx.sessionPersistence`
 * @param {any} options.workspaces `ctx.workspaceRegistry`
 * @param {import('./store.js').PluginStore} options.store
 * @param {string} [options.sessionRoot] MiniMax Code transcript root
 * @param {(message: string) => void} [options.log]
 * @param {string} options.provider model route recorded on imported sessions
 * @param {string} options.modelId model recorded on imported assistant messages
 * @param {(sessionId: string) => boolean} [options.busy] sessions with a live turn
 * @returns {Promise<{ imported: string[], updated: string[], skipped: number, failed: { sessionId: string, message: string }[] }>}
 */
export async function mirrorSessions(options) {
  const { acp, persistence, workspaces, store, log, provider, modelId } = options;
  const busy = options.busy ?? (() => false);
  const imported = [];
  const updated = [];
  const failed = [];
  let skipped = 0;

  await acp.initialize();
  const listed = await acp.listSessions({});
  const sessions = Array.isArray(listed?.sessions) ? listed.sessions : [];
  const index = await indexSessions(options.sessionRoot);

  for (const session of sessions) {
    const mcodeSessionId = session?.sessionId;
    const cwd = session?.cwd;
    if (typeof mcodeSessionId !== 'string' || typeof cwd !== 'string') {
      skipped += 1;
      continue;
    }
    if (busy(mcodeSessionId)) {
      skipped += 1;
      continue;
    }
    const directory = index.get(mcodeSessionId);
    if (directory === undefined) {
      skipped += 1;
      continue;
    }
    let workspace;
    try {
      workspace = await workspaces.resolveByPath(cwd);
    } catch {
      workspace = undefined;
    }
    if (workspace === undefined) {
      skipped += 1;
      continue;
    }
    try {
      const mirror = store.mirrorOf(mcodeSessionId);
      if (mirror?.live === true) {
        skipped += 1;
        continue;
      }
      const wantedTitle = typeof session.title === 'string' ? session.title.trim() : '';
      const fileStat = await statTranscript(directory);
      if (mirror?.dshSessionId !== undefined && fileStat !== null
        && mirror.fileMtimeMs === fileStat.mtimeMs && mirror.fileSize === fileStat.size
        && (!wantedTitle || wantedTitle === mirror.title)) {
        skipped += 1;
        continue;
      }
      const { rows } = await readTranscript(directory);
      const turns = turnsFromRows(rows);
      // A trailing user message without any answer is still in flight: mirror
      // it on a later pass instead of storing a half turn.
      while (turns.length > 0 && !hasReply(turns[turns.length - 1])) turns.pop();
      if (turns.length === 0) {
        skipped += 1;
        continue;
      }
      if (mirror?.dshSessionId !== undefined) {
        const changed = await appendNewTurns({
          persistence, store, mirror, mcodeSessionId, turns, modelId, provider, log, fileStat,
          title: typeof session.title === 'string' ? session.title : '',
        });
        if (changed) updated.push(mirror.dshSessionId);
        else skipped += 1;
        continue;
      }
      const dshSessionId = await createMirror({
        persistence, workspace, store, mcodeSessionId, cwd, turns, modelId, provider, log, fileStat,
        title: typeof session.title === 'string' ? session.title : '',
      });
      imported.push(dshSessionId);
    } catch (error) {
      failed.push({
        sessionId: mcodeSessionId,
        message: error instanceof Error ? error.message : String(error),
      });
      log?.('[minimax-code] mirror failed for ' + mcodeSessionId + ': '
        + (error instanceof Error ? error.message : String(error)));
    }
  }

  return { imported, updated, skipped, failed };
}

function hasReply(turn) {
  return turn.text.length > 0 || turn.reasoning.length > 0 || turn.tools.length > 0;
}

/** Create one stored DSH session holding the whole conversation. */
async function createMirror(context) {
  const { persistence, workspace, store, mcodeSessionId, cwd, turns, modelId, provider, log } = context;
  const limited = turns.slice(-MAX_TURNS_PER_SYNC);
  const rendered = renderTurns({
    turns: limited,
    startTurn: 1,
    startSeq: 0,
    startTime: Date.now() - limited.length * 1000,
    modelId,
    seedSystemMessage: true,
  });
  const firstUserSeq = rendered.events.find((event) => event.type === 'user/message')?.seq ?? 0;
  const chosenTitle = typeof context.title === 'string' && context.title.trim().length > 0
    ? context.title.trim()
    : titleFor(limited);
  const events = [
    ...rendered.events,
    { ...titleEvent(chosenTitle, firstUserSeq), seq: rendered.nextSeq, time: rendered.nextTime },
    {
      ...modelSelectionEvent(provider, modelId),
      seq: rendered.nextSeq + 1,
      time: rendered.nextTime + 1,
    },
  ];
  const version = await sessionFormatVersion(persistence);
  const header = {
    version,
    id: crypto.randomUUID(),
    createdAt: Date.now(),
    cwd,
    isSeeded: false,
  };
  const handle = await persistence.create(header);
  try {
    await handle.append(events);
    await handle.flush();
  } finally {
    await handle.close();
  }
  try {
    await workspace.attachSession(header.id);
  } catch (error) {
    log?.('[minimax-code] attachSession failed: '
      + (error instanceof Error ? error.message : String(error)));
  }
  store.remember(mcodeSessionId, {
    mcodeSessionId,
    dshSessionId: header.id,
    cwd,
    importedTurns: limited.length,
    title: chosenTitle,
    live: false,
    ...(context.fileStat ? { fileMtimeMs: context.fileStat.mtimeMs, fileSize: context.fileStat.size } : {}),
  });
  return header.id;
}

/** Append turns — and a renamed title — that the stored DSH session does not have yet. */
async function appendNewTurns(context) {
  const { persistence, store, mirror, mcodeSessionId, turns, modelId, title, log } = context;
  let events;
  const reader = await persistence.open(mirror.dshSessionId, 'read');
  try {
    const result = await reader.read();
    events = result.events;
  } catch (error) {
    log?.('[minimax-code] cannot read mirror ' + mirror.dshSessionId + ': '
      + (error instanceof Error ? error.message : String(error)));
    store.forget(mcodeSessionId);
    return false;
  } finally {
    await reader.close();
  }
  const storedTurns = events.filter((event) => event.type === 'turn/start').length;
  const pending = turns.slice(storedTurns, storedTurns + MAX_TURNS_PER_SYNC);
  const firstUserSeq = events.find((event) => event.type === 'user/message')?.seq ?? 0;
  const wanted = typeof title === 'string' ? title.trim() : '';
  const rename = wanted.length > 0 && wanted !== mirror.title && firstUserSeq > 0;
  if (pending.length === 0 && !rename) {
    if (context.fileStat && (mirror.fileMtimeMs !== context.fileStat.mtimeMs || mirror.fileSize !== context.fileStat.size)) {
      store.remember(mcodeSessionId, {
        ...mirror,
        fileMtimeMs: context.fileStat.mtimeMs,
        fileSize: context.fileStat.size,
      });
    }
    return false;
  }

  let nextSeq = events.length;
  let nextTime = (events[events.length - 1]?.time ?? Date.now()) + 1;
  const batch = [];
  if (pending.length > 0) {
    const rendered = renderTurns({
      turns: pending,
      startTurn: storedTurns + 1,
      startSeq: nextSeq,
      startTime: nextTime,
      modelId,
      seedSystemMessage: false,
    });
    batch.push(...rendered.events);
    nextSeq = rendered.nextSeq;
    nextTime = rendered.nextTime;
  }
  if (rename) batch.push({ ...titleEvent(wanted, firstUserSeq), seq: nextSeq, time: nextTime });

  const writer = await persistence.open(mirror.dshSessionId, 'write');
  try {
    await writer.append(batch);
    await writer.flush();
  } finally {
    await writer.close();
  }
  store.remember(mcodeSessionId, {
    ...mirror,
    importedTurns: storedTurns + pending.length,
    ...(rename ? { title: wanted } : {}),
    ...(context.fileStat ? { fileMtimeMs: context.fileStat.mtimeMs, fileSize: context.fileStat.size } : {}),
  });
  return true;
}

/** Current session-log format version, read from any stored session. */
async function sessionFormatVersion(persistence) {
  try {
    const all = await persistence.list();
    const version = all?.[0]?.header?.version;
    if (typeof version === 'number') return version;
  } catch {
    // fall through to the current released version
  }
  return 4;
}

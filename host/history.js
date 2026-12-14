import { createHash } from 'node:crypto';
import { open, readdir, readFile, realpath } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { TurnParser, titleFor } from './turns.js';

const validId = id => typeof id === 'string' && /^[a-zA-Z0-9][\w-]{0,199}$/u.test(id);
const excerpt = text => typeof text === 'string' ? text.trim().replace(/\s+/gu, ' ').slice(0, 160) : '';
const mismatch = () => new Error('历史会话不存在或不属于当前工作区。');

function message(parser, role, content) {
  const text = typeof content === 'string' ? content : Array.isArray(content)
    ? content.filter(part => part?.type === 'text').map(part => part.text).join('\n') : '';
  if (!text.trim()) return;
  if (role === 'user') parser.finish();
  parser.push({ sessionUpdate: role === 'user' ? 'user_message_chunk' : 'agent_message_chunk',
    content: { type: 'text', text: text.slice(0, 100_000) } });
  if (parser.turns.length > 400) parser.turns.shift();
}

function summary(parser, id, updatedAt, name) {
  const last = parser.finish();
  return {
    sessionId: id,
    title: excerpt(name) || excerpt(titleFor(parser.turns, id.slice(0, 12))),
    preview: excerpt(last?.text || last?.userText),
    updatedAt,
  };
}

export function claudeHistory(root = path.join(process.env.CLAUDE_CONFIG_DIR || path.join(os.homedir(), '.claude'), 'projects')) {
  const project = cwd => path.join(root, cwd.replace(/[^a-zA-Z0-9]/gu, '-'));
  async function read(cwd, id, preview) {
    if (!validId(id)) throw mismatch();
    const target = path.join(project(cwd), id + '.jsonl');
    if (path.dirname(await realpath(target)) !== await realpath(project(cwd))) throw mismatch();
    const file = await open(target, 'r');
    const parser = new TurnParser();
    let title;
    try {
      const { mtimeMs, size } = await file.stat();
      function consume(line) {
        let row;
        try { row = JSON.parse(line); } catch { return; }
        if (row?.sessionId !== id || row.isSidechain || row.isMeta) return;
        if (row.type === 'custom-title') { title = row.customTitle; return; }
        if (row.type !== 'user' && row.type !== 'assistant') return;
        // Project names are lossy. Check the actual transcript workspace too.
        if (typeof row.cwd !== 'string' || path.resolve(row.cwd) !== cwd) throw mismatch();
        message(parser, row.type, row.message?.content);
      }
      if (preview && size > 128 * 1024) {
        // Avoid loading every full transcript when opening the picker.
        const bytes = 64 * 1024;
        for (const pos of [0, size - bytes]) {
          const { buffer, bytesRead } = await file.read(Buffer.alloc(bytes), 0, bytes, pos);
          for (const line of buffer.toString('utf8', 0, bytesRead).split('\n')) consume(line);
        }
        // A single line larger than 64 KiB (e.g. embedded image or large tool output) can be split
        // across both slices; fall back to streaming lines before treating the session as empty.
        if (!parser.turns.length) {
          for await (const line of file.readLines({ autoClose: false })) consume(line);
        }
      } else {
        for await (const line of file.readLines({ autoClose: false })) consume(line);
      }
      if (!parser.turns.length) throw mismatch();
      const item = summary(parser, id, mtimeMs, title);
      return preview ? item : { turns: parser.turns, cwd };
    } finally { await file.close(); }
  }

  return {
    async listHistory(workspace) {
      const cwd = await realpath(workspace);
      const names = await readdir(project(cwd), { withFileTypes: true }).catch(error => {
        if (error.code === 'ENOENT') return [];
        throw error;
      });
      const result = [];
      for (const entry of names) {
        if (!entry.isFile() || !entry.name.endsWith('.jsonl')) continue;
        const item = await read(cwd, entry.name.slice(0, -6), true).catch(() => null);
        if (item) result.push(item);
      }
      return result.sort((a, b) => b.updatedAt - a.updatedAt);
    },
    async loadHistory(id, workspace) { return read(await realpath(workspace), id, false); },
  };
}

function codexMessages(turns) {
  const parser = new TurnParser();
  for (const turn of turns) {
    for (const item of turn.items ?? []) {
      if (item.type === 'userMessage') message(parser, 'user', item.content);
      if (item.type === 'agentMessage') message(parser, 'assistant', item.text);
    }
  }
  parser.finish();
  return parser;
}

export function codexHistory(withClient) {
  return {
    async listHistory(workspace) {
      const cwd = await realpath(workspace);
      return withClient(cwd, async (client, signal) => {
        const sessions = [];
        const seen = new Set();
        let cursor;
        const pages = new Set();
        do {
          pages.add(cursor);
          const result = await client.request('thread/list', {
            cwd, sourceKinds: ['cli'], archived: false, limit: 50, sortKey: 'updated_at', cursor,
          }, 15_000, signal);
          for (const thread of result?.data ?? []) {
            if (!validId(thread.id) || thread.cwd !== cwd || thread.ephemeral || seen.has(thread.id)) continue;
            if (sessions.length >= 200) break;
            seen.add(thread.id);
            sessions.push({ sessionId: thread.id, title: excerpt(thread.name || thread.preview) || thread.id.slice(0, 12),
              preview: excerpt(thread.preview), updatedAt: thread.updatedAt });
          }
          if (!result?.nextCursor || pages.has(result.nextCursor) || pages.size >= 10) break;
          cursor = result.nextCursor;
        } while (sessions.length < 200);
        // Older CLIs expose just a thread preview. Limit extra reads to the
        // most recent page and use that preview if summaries are unavailable.
        const recent = sessions.slice(0, 12);
        for (let i = 0; i < recent.length; i += 3) {
          await Promise.all(recent.slice(i, i + 3).map(async session => {
            try {
              const page = await client.request('thread/turns/list', {
                threadId: session.sessionId, limit: 1, sortDirection: 'desc', itemsView: 'summary',
              }, 2500, signal);
              const last = codexMessages(page.data).turns.at(-1);
              session.preview = excerpt(last?.text || last?.userText) || session.preview;
            } catch { /* use thread preview */ }
          }));
        }
        return sessions;
      });
    },
    async loadHistory(id, workspace) {
      if (!validId(id)) throw mismatch();
      const cwd = await realpath(workspace);
      return withClient(cwd, async (client, signal) => {
        const meta = await client.request('thread/read', { threadId: id, includeTurns: false }, 15_000, signal);
        const thread = meta?.thread;
        if (thread?.id !== id || thread.cwd !== cwd || thread.ephemeral) throw mismatch();
        let turns = null;
        try {
          const collected = [];
          const cursors = new Set();
          let cursor;
          for (let page = 0; page < 8 && collected.length < 400; page += 1) {
            const res = await client.request('thread/turns/list', {
              threadId: id, limit: 50, sortDirection: 'desc', ...(cursor ? { cursor } : {}),
            }, 15_000, signal);
            const batch = Array.isArray(res?.data) ? res.data : [];
            collected.push(...batch);
            cursor = res?.nextCursor;
            if (typeof cursor !== 'string' || !cursor || cursors.has(cursor)) break;
            cursors.add(cursor);
          }
          turns = collected.slice(0, 400).reverse();
        } catch (error) {
          const msg = String(error?.message ?? '');
          const unsupported = error?.rpcCode === -32601
            || /method not found|unknown method|unknown variant `thread\/turns\/list`/iu.test(msg);
          if (!unsupported) throw error;
        }
        if (turns === null) {
          const full = Array.isArray(thread.turns) && thread.turns.length
            ? thread
            : (await client.request('thread/read', { threadId: id, includeTurns: true }, 30_000, signal))?.thread;
          if (full?.id !== id || full.cwd !== cwd || full.ephemeral) throw mismatch();
          turns = full.turns ?? [];
        }
        const parser = codexMessages(turns);
        if (!parser.turns.length) throw new Error('未找到可导入的 Codex 对话。');
        return { turns: parser.turns, cwd, defaultModel: thread.model || undefined };
      });
    },
  };
}

// Recover mappings even for older bindings that have no DSH session ID
// inside the file. Restrict lookup to sessions still in DSH storage.
export async function existingImports(directory, workspace, stored) {
  const cwd = await realpath(workspace);
  const known = new Map();
  for (const { header } of stored) {
    if (header?.id && (header.cwd === cwd || header.cwd === workspace)) {
      const name = createHash('sha256').update(header.id).digest('hex') + '.json';
      known.set(name, header.id);
    }
  }
  const result = new Map();
  for (const name of await readdir(directory).catch(error => {
    if (error.code === 'ENOENT') return [];
    throw error;
  })) {
    if (!known.has(name)) continue;
    try {
      const binding = JSON.parse(await readFile(path.join(directory, name), 'utf8'));
      if (binding.cwd === cwd && binding.id) result.set(binding.id, known.get(name));
    } catch (error) {
      if (error.code !== 'ENOENT' && !(error instanceof SyntaxError)) throw error;
    }
  }
  return result;
}

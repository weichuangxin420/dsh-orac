/**
 * Read MiniMax Code's own session transcript from disk.
 *
 * `mcode acp` replays only user messages through `session/load`, but the CLI
 * persists every message under
 * `~/.minimax/v2/sessions/<year>/<month>/<day>/<time>-session_<base64(id)>/messages.jsonl`.
 * Reading that file is what makes a faithful mirror possible.
 */

import { readFile, readdir, stat } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

const SESSION_MARKER = 'session_';
const MAX_TRANSCRIPT_BYTES = 64 * 1024 * 1024;

/** Default transcript root used by `mcode`. */
export function defaultSessionRoot() {
  return path.join(os.homedir(), '.minimax', 'v2', 'sessions');
}

function decodeSessionId(encoded) {
  const normalized = encoded.replace(/-/gu, '+').replace(/_/gu, '/');
  const padded = normalized + '='.repeat((4 - (normalized.length % 4)) % 4);
  try {
    const decoded = Buffer.from(padded, 'base64').toString('utf8');
    return /^[\w.-]{4,200}$/u.test(decoded) ? decoded : undefined;
  } catch {
    return undefined;
  }
}

/**
 * Index every session directory below the store root.
 * @param {string} [root]
 * @returns {Promise<Map<string, string>>} session id -> directory
 */
export async function indexSessions(root = defaultSessionRoot()) {
  const index = new Map();
  let years;
  try {
    years = await readdir(root, { withFileTypes: true });
  } catch {
    return index;
  }
  for (const year of years) {
    if (!year.isDirectory() || !/^\d{4}$/u.test(year.name)) continue;
    const yearPath = path.join(root, year.name);
    for (const month of await safeReaddir(yearPath)) {
      if (!month.isDirectory()) continue;
      const monthPath = path.join(yearPath, month.name);
      for (const day of await safeReaddir(monthPath)) {
        if (!day.isDirectory()) continue;
        const dayPath = path.join(monthPath, day.name);
        for (const entry of await safeReaddir(dayPath)) {
          if (!entry.isDirectory()) continue;
          const at = entry.name.lastIndexOf(SESSION_MARKER);
          if (at < 0) continue;
          const sessionId = decodeSessionId(entry.name.slice(at + SESSION_MARKER.length));
          if (sessionId === undefined) continue;
          index.set(sessionId, path.join(dayPath, entry.name));
        }
      }
    }
  }
  return index;
}

async function safeReaddir(directory) {
  try {
    return await readdir(directory, { withFileTypes: true });
  } catch {
    return [];
  }
}

/** Lightweight metadata for one stored transcript so unchanged files can be skipped. */
export async function statTranscript(directory) {
  try {
    const info = await stat(path.join(directory, 'messages.jsonl'));
    return info.isFile() ? { size: info.size, mtimeMs: info.mtimeMs } : null;
  } catch {
    return null;
  }
}

/**
 * Read one stored transcript.
 * @param {string} directory session directory
 * @returns {Promise<{ rows: any[], updatedAt: number | null }>}
 */
export async function readTranscript(directory) {
  const rows = [];
  let updatedAt = null;
  try {
    const transcriptPath = path.join(directory, 'messages.jsonl');
    const info = await stat(transcriptPath);
    if (!info.isFile() || info.size > MAX_TRANSCRIPT_BYTES) return { rows, updatedAt };
    const raw = await readFile(transcriptPath, 'utf8');
    if (raw.length > MAX_TRANSCRIPT_BYTES) return { rows, updatedAt };
    for (const line of raw.split('\n')) {
      const trimmed = line.trim();
      if (trimmed.length === 0) continue;
      try {
        const row = JSON.parse(trimmed);
        if (row !== null && typeof row === 'object' && row.message !== null && typeof row.message === 'object') {
          rows.push(row);
        }
      } catch {
        // a torn trailing line must not discard the transcript
      }
    }
  } catch {
    return { rows, updatedAt };
  }
  try {
    const manifest = JSON.parse(await readFile(path.join(directory, 'manifest.json'), 'utf8'));
    if (typeof manifest?.updatedAtMs === 'number') updatedAt = manifest.updatedAtMs;
  } catch {
    // the manifest is advisory only
  }
  return { rows, updatedAt };
}

/** Remove CLI-injected context notices from one user turn. */
export function cleanUserText(text) {
  return String(text ?? '')
    .replace(/<system-reminder>[\s\S]*?<\/system-reminder>\s*/gu, '')
    .replace(/^\s*<agent-context>[\s\S]*?<\/agent-context>\s*/gu, '')
    // Context notices the harness appends as their own user message.
    .replace(/^Time sampled while preparing turn[^\n]*\n?/gmu, '')
    .replace(/^Browser time zone for this request:[^\n]*\n?/gmu, '')
    .replace(/^Elapsed since the preceding model-visible message:[^\n]*$/gmu, '')
    .trim();
}

/**
 * Fold stored messages into one record per user turn.
 * @param {any[]} rows entries of `messages.jsonl`
 * @returns {ReturnType<typeof import('./turns.js').emptyTurn>[]}
 */
export function turnsFromRows(rows) {
  const turns = [];
  let current = null;
  const chunk = (text) => {
    if (typeof text !== 'string' || text.length === 0) return '';
    return text;
  };
  for (const row of rows) {
    const message = row.message;
    const role = message.role;
    if (role === 'user') {
      const text = (Array.isArray(message.content) ? message.content : [])
        .map((block) => (block?.type === 'text' ? String(block.text ?? '') : block?.type === 'image' ? '\n[image]\n' : ''))
        .join('');
      current = {
        userText: cleanUserText(text),
        userImages: 0,
        text: '',
        reasoning: '',
        tools: [],
        usage: null,
        complete: true,
        updatedAt: typeof row.timestamp === 'number' ? row.timestamp : 0,
      };
      turns.push(current);
      continue;
    }
    if (current === null) continue;
    if (role === 'assistant') {
      for (const block of Array.isArray(message.content) ? message.content : []) {
        if (block?.type === 'text') {
          const text = chunk(block.text);
          if (text.length === 0) continue;
          current.text = current.text.length === 0 ? text : current.text + '\n\n' + text;
        } else if (block?.type === 'thinking') {
          current.reasoning += chunk(block.thinking);
        } else if (block?.type === 'toolCall') {
          current.tools.push({
            id: typeof block.id === 'string' ? block.id : 'tool-' + String(current.tools.length + 1),
            name: typeof block.name === 'string' ? block.name : 'tool',
            title: '',
            input: block.arguments === undefined ? '{}' : JSON.stringify(block.arguments, null, 2),
            output: '',
            status: 'completed',
            isError: false,
          });
        }
      }
      continue;
    }
    if (role === 'toolResult') {
      const callId = typeof message.toolCallId === 'string' ? message.toolCallId : undefined;
      const target = callId === undefined
        ? current.tools.find((tool) => tool.output.length === 0)
        : current.tools.find((tool) => tool.id === callId);
      if (target === undefined) continue;
      const output = (Array.isArray(message.content) ? message.content : [])
        .map((block) => (block?.type === 'text' ? String(block.text ?? '') : ''))
        .join('\n')
        .trim();
      target.output = output;
      if (message.isError === true) {
        target.isError = true;
        target.status = 'failed';
      }
    }
  }
  return turns;
}

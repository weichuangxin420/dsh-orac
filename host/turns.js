/**
 * Conversation-shape helpers shared by the importer and the model adapter.
 *
 * ACP reports one turn as a stream of `session/update` notifications. This
 * module folds that stream into turn records and renders records as the
 * event-sourced vocabulary a DSH session log is written in.
 */

import { randomUUID } from 'node:crypto';

const MAX_TOOL_OUTPUT_CHARS = 16_000;
const MAX_TOOL_ARGUMENT_CHARS = 8_000;

/** One user turn with the assistant work that answered it. */
function emptyTurn() {
  return {
    userText: '',
    userImages: 0,
    text: '',
    reasoning: '',
    tools: [],
    usage: null,
    complete: false,
    updatedAt: 0,
  };
}

/**
 * Fold `session/update` notifications into ordered turn records.
 *
 * A `user_message_chunk` opens a turn; every assistant update after it belongs
 * to that turn until the next user chunk. A turn counts as complete once any
 * assistant content arrived and the caller marks it finished.
 */
export class TurnParser {
  /** @type {ReturnType<typeof emptyTurn>[]} */
  turns = [];

  /** Handle one `session/update` payload. */
  push(update) {
    if (update === null || typeof update !== 'object') return;
    const kind = update.sessionUpdate;
    if (kind === 'user_message_chunk') {
      const text = contentText(update.content);
      // A second user chunk in the same turn (attachment follow-up) extends it.
      if (this.turns.length > 0 && !hasAssistantContent(this.turns[this.turns.length - 1])) {
        const turn = this.turns[this.turns.length - 1];
        turn.userText = appendText(turn.userText, text);
        return;
      }
      const turn = emptyTurn();
      turn.userText = text;
      this.turns.push(turn);
      return;
    }
    const turn = this.turns[this.turns.length - 1];
    if (turn === undefined) return;
    turn.updatedAt = Date.now();
    switch (kind) {
      case 'agent_message_chunk':
        turn.text = appendText(turn.text, contentText(update.content));
        break;
      case 'agent_thought_chunk':
        turn.reasoning = appendText(turn.reasoning, contentText(update.content));
        break;
      case 'tool_call':
        upsertTool(turn, update);
        break;
      case 'tool_call_update':
        upsertTool(turn, update);
        break;
      case 'usage_update':
        if (typeof update.used === 'number') turn.usage = { used: update.used, size: update.size ?? null };
        break;
      default:
        break;
    }
  }

  /** Mark the newest turn finished and return it. */
  finish(usage) {
    const turn = this.turns[this.turns.length - 1];
    if (turn === undefined) return null;
    turn.complete = true;
    if (usage !== null && usage !== undefined) turn.usage = { ...turn.usage, ...usage };
    return turn;
  }
}

function hasAssistantContent(turn) {
  return turn.text.length > 0 || turn.reasoning.length > 0 || turn.tools.length > 0;
}

function appendText(previous, next) {
  if (typeof next !== 'string' || next.length === 0) return previous;
  return previous + next;
}

function contentText(content) {
  if (content === null || content === undefined) return '';
  if (typeof content === 'string') return content;
  if (Array.isArray(content)) return content.map(contentText).join('');
  if (typeof content.text === 'string') return content.text;
  if (content.type === 'image') return '\n[image]\n';
  return '';
}

function upsertTool(turn, update) {
  const id = typeof update.toolCallId === 'string' ? update.toolCallId : undefined;
  if (id === undefined) return;
  let entry = turn.tools.find((candidate) => candidate.id === id);
  if (entry === undefined) {
    entry = { id, name: 'tool', title: '', status: 'pending', input: '', output: '', isError: false };
    turn.tools.push(entry);
  }
  if (typeof update.name === 'string' && update.name.length > 0) entry.name = update.name;
  if (typeof update.title === 'string' && update.title.length > 0) entry.title = update.title;
  if (typeof update.status === 'string') entry.status = update.status;
  const rawInput = update.rawInput ?? update.input;
  if (rawInput !== undefined && rawInput !== null) entry.input = truncate(stringifyInput(rawInput), MAX_TOOL_ARGUMENT_CHARS);
  const output = toolOutput(update);
  if (output.length > 0) entry.output = truncate(output, MAX_TOOL_OUTPUT_CHARS);
  if (update.status === 'failed' || update.isError === true) entry.isError = true;
}

function stringifyInput(input) {
  if (typeof input === 'string') return input;
  try {
    return JSON.stringify(input, null, 2);
  } catch {
    return String(input);
  }
}

function toolOutput(update) {
  const parts = [];
  if (Array.isArray(update.content)) {
    for (const entry of update.content) {
      if (entry === null || typeof entry !== 'object') continue;
      if (entry.type === 'content' && entry.content !== undefined) parts.push(contentText(entry.content));
      else if (entry.type === 'diff') parts.push(renderDiff(entry));
      else if (typeof entry.text === 'string') parts.push(entry.text);
    }
  }
  if (typeof update.rawOutput === 'string') parts.push(update.rawOutput);
  else if (update.rawOutput !== undefined && update.rawOutput !== null) parts.push(stringifyInput(update.rawOutput));
  return parts.filter((part) => part.length > 0).join('\n');
}

function renderDiff(entry) {
  const path = typeof entry.path === 'string' ? entry.path : '(diff)';
  return '--- ' + path + '\n' + (typeof entry.newText === 'string' ? entry.newText : '');
}

function truncate(text, limit) {
  if (text.length <= limit) return text;
  return text.slice(0, limit) + '\n… [' + String(text.length - limit) + ' more characters]';
}

/**
 * Title for an imported conversation: the first meaningful user line, capped
 * to a sidebar-sized string.
 * @param {ReturnType<typeof emptyTurn>[]} turns
 */
export function titleFor(turns, fallback = 'MiniMax Code 会话') {
  for (const turn of turns) {
    const line = turn.userText.split('\n').map((part) => part.trim()).find((part) => part.length > 0);
    if (line !== undefined) {
      const cleaned = line.replace(/^#+\s*/u, '').replace(/\s+/gu, ' ');
      return cleaned.length > 60 ? cleaned.slice(0, 59) + '…' : cleaned;
    }
  }
  return fallback;
}

/**
 * Render turns as DSH session events.
 *
 * @param {object} options
 * @param {ReturnType<typeof emptyTurn>[]} options.turns turns to render
 * @param {number} options.startTurn turn number of the first rendered record
 * @param {number} [options.startSeq] seq of the first rendered event
 * @param {number} [options.startTime] monotonic clock floor
 * @param {string} options.modelId model recorded on assistant messages
 * @param {boolean} [options.seedSystemMessage] include the leading system prompt message
 * @returns {{ events: any[], nextSeq: number, nextTime: number, nextTurn: number }}
 */
export function renderTurns(options) {
  const events = [];
  let seq = options.startSeq ?? 0;
  let time = options.startTime ?? Date.now();
  let turnNumber = options.startTurn ?? 1;
  const modelId = options.modelId;
  const provider = options.provider ?? 'minimax-code';

  const add = (event) => {
    const record = { ...event, seq, time };
    seq += 1;
    events.push(record);
    return record.seq;
  };
  const step = () => {
    time += 1;
  };

  for (const turn of options.turns) {
    const turnIndex = turnNumber;
    turnNumber += 1;
    step();
    add({ type: 'turn/start', data: { turn: turnIndex } });
    step();
    add({ type: 'step/start', data: { turn: turnIndex, step: 1 } });
    if (turnIndex === 1 && options.seedSystemMessage === true) {
      add({
        type: 'system/message',
        data: {
          turn: turnIndex,
          step: 1,
          message: {
            id: randomUUID(),
            role: 'system',
            content: [],
            source: { kind: 'system-prompt' },
          },
        },
        surfaceOp: 'append',
      });
    }
    add({
      type: 'user/message',
      data: {
        id: randomUUID(),
        role: 'user',
        content: [{ type: 'text', text: turn.userText.length > 0 ? turn.userText : '[image]' }],
        source: { kind: 'user' },
      },
      surfaceOp: 'append',
    });

    const content = [];
    if (turn.reasoning.length > 0) content.push({ type: 'reasoning', text: turn.reasoning });
    if (turn.text.length > 0) content.push({ type: 'text', text: turn.text });
    for (const tool of turn.tools) {
      content.push({
        type: 'tool-call',
        id: tool.id,
        name: tool.name,
        arguments: tool.input.length > 0 ? tool.input : '{}',
      });
    }
    if (content.length > 0) {
      add({
        type: 'assistant/message',
        data: {
          turn: turnIndex,
          step: 1,
          message: {
            id: randomUUID(),
            role: 'assistant',
            content,
            source: { kind: 'model', provider, model: modelId },
          },
          stream: [],
          ...(turn.usage === null || turn.usage === undefined ? {} : { usage: usageOf(turn.usage) }),
        },
        surfaceOp: 'append',
      });
    }
    const callSeqs = [];
    for (const tool of turn.tools) {
      callSeqs.push(add({
        type: 'tool/call',
        data: {
          turn: turnIndex,
          step: 1,
          callId: tool.id,
          name: tool.name,
          arguments: tool.input.length > 0 ? tool.input : '{}',
        },
      }));
    }
    for (const [index, tool] of turn.tools.entries()) {
      add({
        type: 'tool/result',
        data: {
          turn: turnIndex,
          step: 1,
          message: {
            id: randomUUID(),
            role: 'tool',
            content: [{ type: 'text', text: tool.output.length > 0 ? tool.output : tool.title }],
            ...(tool.isError ? { isError: true } : {}),
            source: { kind: 'tool', callId: tool.id },
            toolCallId: tool.id,
          },
        },
        surfaceOp: 'append',
        sourceEventSeqs: [callSeqs[index]],
      });
    }
    step();
    add({ type: 'step/end', data: { turn: turnIndex, step: 1 } });
    add({ type: 'turn/end', data: { turn: turnIndex, reason: { kind: 'completed' } } });
  }

  return { events, nextSeq: seq, nextTime: time, nextTurn: turnNumber };
}

/** Map an ACP usage record onto the harness `TokenUsage` shape. */
export function usageOf(usage) {
  const input = numberOrZero(usage.inputTokens);
  const output = numberOrZero(usage.outputTokens);
  const total = numberOrZero(usage.totalTokens);
  const cacheRead = numberOrZero(usage.cachedReadTokens);
  return {
    inputTokens: input,
    outputTokens: output,
    ...(total > 0 ? { totalTokens: total } : {}),
    ...(cacheRead > 0 ? { cacheReadTokens: cacheRead } : {}),
  };
}

function numberOrZero(value) {
  return typeof value === 'number' && Number.isFinite(value) && value > 0 ? Math.round(value) : 0;
}

/** Build the `model/selection` event that binds a session to this provider. */
export function modelSelectionEvent(provider, modelId) {
  return { type: 'model/selection', data: { provider, model: modelId } };
}

/**
 * Build the `session/title` event written once per imported session.
 *
 * A non-user title must reference the user messages it summarizes, so the
 * caller passes the seq of the first mirrored `user/message` event.
 * @param {string} title sidebar title
 * @param {number} messageSeq seq of an earlier user message
 */
export function titleEvent(title, messageSeq) {
  return {
    type: 'session/title',
    data: { title, messageSeqs: [messageSeq], source: { kind: 'fallback' } },
  };
}

/** Extract the plain text of one content block list. */
export function blocksText(blocks) {
  const parts = [];
  for (const block of blocks) {
    if (block?.type === 'text' && typeof block.text === 'string') parts.push(block.text);
  }
  return parts.join('\n');
}

// Re-exported for tests that build updates directly.
export const __test = { emptyTurn, upsertTool, contentText };

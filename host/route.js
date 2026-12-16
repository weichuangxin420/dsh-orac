import { AsyncLocalStorage } from 'node:async_hooks';
import { createQueue, normalizeToolActivity, PROVIDER as MINIMAX } from './adapter.js';
import { readFileBlock, readImageBlock } from './attachments.js';
import { unifiedDiff } from './diff.js';
import { cleanUserText } from './session-store.js';

export const CODEX = 'codex-bridge';
export const ANTIGRAVITY = 'antigravity-cli';
export const CLAUDE_CODE = 'claude-code-cli';
export const CODEX_CLI = 'codex-cli';
export const OPENCODE = 'opencode-acp';

function isUserMessage(message) {
  return message?.role === 'user' && (!message.source?.kind || message.source.kind === 'user');
}

function latestUser(messages) {
  // Do not replay DSH history or a synthetic context contribution into the live thread.
  const pending = messages.slice(messages.findLastIndex(message => message.role === 'assistant') + 1);
  return pending.findLast(isUserMessage);
}

// Every user message the harness claimed for this step, in transcript order.
// A steering boundary claims the whole next-step inbox, so there may be several.
function pendingUsers(messages) {
  const pending = messages.slice(messages.findLastIndex(message => message.role === 'assistant') + 1);
  return pending.filter(isUserMessage);
}

function isSteerableUser(message) {
  return isUserMessage(message) && Array.isArray(message.content) && message.content.length > 0
    && message.content.every(block => block?.type === 'text');
}

function messageText(message) {
  return (message.content ?? []).filter(block => block?.type === 'text').map(block => block.text).join('\n');
}

// DSH projects each file to a text handle just before adapter dispatch. Keep
// only this request's typed references across that projection. Never interpret
// a path or a handle pasted into user text as an attachment.
const fileInputs = new AsyncLocalStorage();
export function preserveCodexFiles(request, next) {
  if (request.provider !== CODEX || request.purpose !== undefined || !request.sessionId) return next();
  const user = latestUser(request.messages);
  if (!user?.content.some(block => block.type === 'file')) return next();
  const scope = { sessionId: request.sessionId, id: user.id, files: user.content.map(b => b.type === 'file' ? b : null) };
  const stream = next();
  return {
    [Symbol.asyncIterator]() {
      const iterator = stream[Symbol.asyncIterator]();
      // The adapter is a lazy generator, so its work happens during next().
      return {
        next: () => fileInputs.run(scope, () => iterator.next()),
        return: iterator.return?.bind(iterator),
        throw: iterator.throw?.bind(iterator),
      };
    },
  };
}

async function promptOf(ctx, request, { name, separateFiles }, signal, user = latestUser(request.messages)) {
  const original = separateFiles && fileInputs.getStore();
  const filesByIndex = original && original.sessionId === request.sessionId && original.id === user?.id
    && original.files.length === user?.content.length ? original.files : [];
  const attachments = ctx.get?.('attachments');
  const images = [];
  const files = [];
  const texts = [];
  for (const [index, projected] of (user?.content ?? []).entries()) {
    const block = filesByIndex[index] ?? projected;
    if (block.type === 'text') texts.push(block.text);
    else if (block.type === 'image') {
      const resolved = await readImageBlock(attachments, block, signal);
      if (resolved?.kind === 'image') images.push(resolved.image);
      else if (resolved?.kind === 'text') texts.push(resolved.text);
      else throw new Error(name + ' 当前支持文字和图片，请直接引用工作区中的文件路径。');
    } else if (block.type === 'file') {
      const resolved = await readFileBlock(attachments, block, signal, { separateFiles });
      if (typeof resolved === 'string') texts.push(projected.type === 'text' ? projected.text : resolved);
      else if (resolved) files.push(resolved);
      else throw new Error(name + ' 当前支持文字和图片，请直接引用工作区中的文件路径。');
    } else throw new Error(name + ' 当前支持文字和图片，请直接引用工作区中的文件路径。');
  }
  const text = cleanUserText(texts.join('\n'));
  if (!text && !images.length && !files.length) throw new Error('没有可发送给 ' + name + ' 的内容。');
  return { text, images, files };
}

function buildApprovalDiff(item) {
  if (!item?.change) return null;
  if (typeof item.change.text === 'string') return item.change;
  return unifiedDiff(item.change.before, item.change.after, { path: item.path });
}

/**
 * Whether the operator explicitly selected DSH's `danger-full-access` permission
 * preset for this session. Under that preset DSH sets `approval/policy: "never"`
 * (which causes `approval.request()` to reject deterministically in 1 ms because
 * native DSH tools skip approval prompts under full access). Honoring the preset
 * here lets ORAC tools run without hitting that auto-reject, while keeping
 * non-full-access `never` sessions (such as headless CI) strictly fail-closed.
 */
export function isFullAccessPreset(ctx, agent) {
  const session = agent?.session;
  if (!session) return false;
  try {
    const presets = ctx.get?.('permissionPresets');
    if (typeof presets?.current === 'function') return presets.current(session) === 'danger-full-access';
    // Older hosts expose only the durable events. Each setting can change
    // independently after the preset was selected, including approval/policy.
    let preset, sandbox, approval;
    for (const event of session.snapshotEvents?.() ?? []) {
      if (event?.type === 'permission/preset') preset = event.data?.preset;
      if (event?.type === 'sandbox/mode') sandbox = event.data?.mode;
      if (event?.type === 'approval/policy') approval = event.data?.policy;
    }
    return preset === 'danger-full-access' && sandbox === 'danger-full-access' && approval === 'never';
  } catch {
    return false;
  }
}

function interactions(ctx, agent, name, activity) {
  return {
    async approve(item, signal) {
      if (signal.aborted) return false;
      if (isFullAccessPreset(ctx, agent)) return true;
      const approval = ctx.get('approval');
      if (!approval) return false;
      const diff = buildApprovalDiff(item);
      const diffText = diff?.text;
      const workdir = item.workdir || agent.session.header.cwd;
      const reason = [
        name + ' · ' + item.name,
        workdir,
        item.command,
        [item.changeAction, item.path].filter(Boolean).join(' '),
        diffText?.length > 4000 ? diffText.slice(0, 4000) + '\n…（仅显示前 4000 个字符）' : diffText,
      ].filter(Boolean).join('\n');
      const clear = activity?.setApproval(agent.session.id ?? item.sessionId, item.id, {
        agent: name,
        name: item.name,
        workdir,
        command: item.command,
        path: item.path,
        changeAction: item.changeAction,
        diff: diff ? { path: diff.path, text: diff.text, added: diff.added, removed: diff.removed, truncated: Boolean(diff.truncated) } : null,
      });
      try {
        const outcome = await approval.request({
          agent, signal, callId: item.id, toolName: item.name, reason,
        });
        return !signal.aborted && outcome === 'allowed-once';
      } finally {
        clear?.();
      }
    },
    async ask(input, signal) {
      const service = ctx.get('userQuestions');
      if (!service || signal.aborted || input.type !== 'toolInput'
        || input.questions.some(question => question.isSecret)) return {};
      const questions = input.questions.map(({ id, header, question, options }) =>
        ({ id, header, question, ...(options.length ? { options } : {}) }));
      const result = await service.ask({ agent, signal, questions });
      return Object.fromEntries(result.answers.map(answer => [
        answer.id, [...answer.selected, ...(answer.custom ? [answer.custom] : [])],
      ]));
    },
  };
}

function maybeApplyTitle(agent, title) {
  if (typeof title !== 'string' || !title.trim()) return;
  if (typeof agent.session?.append !== 'function' || typeof agent.session?.snapshotEvents !== 'function') return;
  try {
    const events = agent.session.snapshotEvents();
    if (events.some(event => event.type === 'session/title')) return;
    const firstUser = events.find(event => event.type === 'user/message');
    if (typeof firstUser?.seq !== 'number') return;
    agent.session.append('session/title', {
      title: title.trim().slice(0, 80),
      messageSeqs: [firstUser.seq],
      source: { kind: 'fallback' },
    });
  } catch {
    // Title adoption is best-effort and must never fail a turn.
  }
}

const toolStates = {
  approval: '等待确认', running: '运行中', completed: '已完成',
  declined: '已拒绝', failed: '失败', stopped: '已停止',
};

async function* streamTurn(ctx, request, lifetime, route, extra = {}) {
  const agent = ctx.agents.get(request.sessionId);
  if (!agent) throw new Error('请先在 ORAC 工作区中新建 ' + route.name + ' 会话。');
  const cancel = new AbortController();
  const signal = AbortSignal.any([cancel.signal, lifetime, request.signal].filter(Boolean));
  const prompt = await promptOf(ctx, request, route, signal);
  signal.throwIfAborted();
  const queue = createQueue();
  const activity = extra.activity;
  // ORAC renders agent tool activity as cards under the turn and in the live
  // dock, so by default none of it is folded into the chat stream.
  const toolActivity = normalizeToolActivity(extra.toolActivity);
  const turnNumber = Math.max(1, (agent.session.snapshotEvents?.() ?? []).filter(e => e.type === 'turn/start').length);
  activity?.startTurn(request.sessionId, turnNumber, route.provider);

  let failure;
  let outcome = 'aborted';
  const done = Promise.resolve().then(() => route.run({
    sessionId: request.sessionId,
    workspace: agent.session.header.cwd,
    model: request.model,
    reasoningEffort: request.reasoningEffort,
    signal,
    ...prompt,
  }, {
    emit: event => queue.push(event),
    ...interactions(ctx, agent, route.name, activity),
  }))
    .catch(error => { failure = error; }).finally(() => queue.close());

  // Tool progress in the LLM stream is display-only. Emitting DSH tool-call blocks
  // would execute the same operation again after the external agent has already performed it.
  // Rich tool cards and diff previews are served separately through ORAC's activity store.
  let index = -1;
  let block;
  let messageId;
  let usage;
  const received = new Map();
  const end = () => ({ type: 'block-end', index, block });
  try {
    for (;;) {
      const next = await queue.next();
      if (next.done) break;
      const event = next.value;
      if (event.type === 'usage') {
        const cacheRead = event.usage.cacheReadTokens ?? event.usage.cachedInputTokens;
        usage = {
          inputTokens: event.usage.inputTokens,
          outputTokens: event.usage.outputTokens,
          ...(event.usage.totalTokens ? { totalTokens: event.usage.totalTokens } : {}),
          ...(cacheRead ? { cacheReadTokens: cacheRead } : {}),
        };
        continue;
      }
      if (event.type === 'turn-diff') {
        activity?.recordTurnDiff?.(request.sessionId, turnNumber, event.patch);
        continue;
      }
      if (event.type === 'title') {
        maybeApplyTitle(agent, event.title);
        continue;
      }
      let delta = event.text;
      let type = event.type === 'text' ? 'text' : 'reasoning';
      if (event.type === 'tool') {
        activity?.recordTool(request.sessionId, turnNumber, route.provider, event);
        if (toolActivity === 'off') continue;
        if (event.statusChanged === false) continue;
        const state = toolStates[event.status];
        if (!state) continue;
        delta = '\n' + event.name + ' · ' + state + '\n';
        if (toolActivity === 'text') type = 'text';
      } else if (event.type === 'text') {
        // A completed item repeats the full answer. Its deltas may be split
        // across several blocks by concurrent progress notifications.
        const prior = received.get(event.id) ?? '';
        if (event.complete) {
          if (!event.text.startsWith(prior)) {
            if (messageId === event.id && block?.text === prior) block.text = event.text;
            continue;
          }
          delta = event.text.slice(prior.length);
        }
        if (!delta) continue;
        received.set(event.id, prior + delta);
      } else if (!delta) continue;
      if (block?.type !== type || (type === 'text' && messageId !== event.id)) {
        if (block) yield end();
        messageId = event.id;
        block = { type, text: '' };
        yield { type: 'block-start', index: ++index, blockType: type };
      }
      block.text += delta;
      yield { type: type === 'text' ? 'text-delta' : 'reasoning-delta', index, text: delta };
    }
    if (block) yield end();
    if (signal.aborted) throw signal.reason;
    if (failure) throw failure;
    if (!block) throw new Error(route.name + ' 未返回内容，请检查连接状态。');
    if (usage) yield { type: 'usage', usage };
    outcome = 'completed';
    yield { type: 'finish', reason: { kind: 'stop' } };
  } catch (error) {
    if (!signal.aborted) outcome = 'error';
    throw error;
  } finally {
    // Cancelling outstanding work during cleanup must not change the outcome.
    cancel.abort();
    await done;
    await activity?.finishTurn(request.sessionId, turnNumber, outcome, route.errorCode);
  }
}

/* ------------------------------------------------------------------ *
 * Step-boundary steering for remote sessions that can inject input.  *
 *                                                                    *
 * DSH appends a claimed `user/message` itself at the start of every  *
 * step and keeps a turn alive while next-step input is pending. The  *
 * adapter therefore only has to end its stream early when a steering *
 * message arrives; the next step carries that message and forwards   *
 * it to the remote turn through `turn/steer`.                        *
 * ------------------------------------------------------------------ */

function wakeYield(turn) {
  turn.yieldRequested = true;
  const resolve = turn.gateResolve;
  if (!resolve) return;
  turn.gate = null;
  turn.gateResolve = null;
  resolve({ kind: 'yield' });
}

// Resolves the next queue event or a yield request. When a yield wins, the
// pending queue.next() promise stays on the turn so the next step neither
// loses nor duplicates an event.
async function nextStepEvent(turn) {
  if (turn.yieldRequested) {
    turn.yieldRequested = false;
    return { kind: 'yield' };
  }
  if (!turn.gate) turn.gate = new Promise(resolve => { turn.gateResolve = resolve; });
  const pending = turn.pending ?? (turn.pending = turn.queue.next());
  const winner = await Promise.race([pending.then(result => ({ result })), turn.gate]);
  if (winner.kind === 'yield') return winner;
  turn.pending = null;
  return winner.result.done ? { kind: 'end' } : { kind: 'event', value: winner.result.value };
}

// Only a refusal that proves the turn did not consume the input may fall back
// to a fresh turn. Timeouts and dropped transports could have delivered it.
const DEFINITE_STEER_REFUSALS = new Set([
  'not_running', 'steer_failed', 'turn_busy', 'codex_error',
  'invalid_thread', 'invalid_message', 'invalid_request', 'invalid_policy', 'invalid_sandbox',
]);
function isUncertainSteerError(error) {
  if (error?.name === 'TimeoutError') return true;
  return !DEFINITE_STEER_REFUSALS.has(error?.code);
}

/**
 * Per-adapter delivery ledger. It observes `agent/inbox/spliced` session
 * events (the harness still owns `user/message`) and wakes a paused remote
 * turn when the harness accepts a new next-step user message.
 */
export function createSteerRegistry({ onTurnEnd } = {}) {
  const states = new Map();
  const stateFor = (sessionId, turnNumber) => {
    let state = states.get(sessionId);
    if (!state) {
      state = { turn: null, sent: new Set(), turnNumber };
      states.set(sessionId, state);
    }
    if (state.turnNumber !== turnNumber) {
      // A new DSH turn never inherits the previous turn's remote turn or ledger.
      state.turnNumber = turnNumber;
      state.sent = new Set();
      state.turn = null;
    }
    return state;
  };
  const note = (sessionId, event) => {
    if (typeof sessionId !== 'string' || !sessionId || !event) return;
    const state = states.get(sessionId);
    if (event.type === 'turn/end') {
      // A step that yielded for steering and then ended without another step
      // (cancelled pending steer or Stop) still has to close its activity turn.
      const turn = state?.turn;
      const yielded = turn?.yielded === true;
      if (state) state.turn = null;
      if (!yielded || turn.activityClosed) return;
      turn.activityClosed = true;
      const reason = event.data?.reason?.kind;
      onTurnEnd?.(sessionId, state.turnNumber, reason === 'aborted' ? 'aborted' : reason === 'error' ? 'error' : 'completed');
      return;
    }
    if (event.type !== 'agent/inbox/spliced') return;
    const data = event.data;
    if (!data || data.target !== 'next-step') return;
    const turn = state?.turn;
    if (!turn || !turn.steerable || turn.settled || turn.signal.aborted) return;
    const inserted = Array.isArray(data.inserted) ? data.inserted : [];
    if (!inserted.some(isSteerableUser)) return;
    wakeYield(turn);
  };
  return { stateFor, note, states, clear: () => states.clear() };
}

async function* streamSteerableTurn(ctx, request, lifetime, route, extra, registry) {
  const sessionId = request.sessionId;
  const agent = ctx.agents.get(sessionId);
  if (!agent) throw new Error('请先在 ORAC 工作区中新建 ' + route.name + ' 会话。');
  const activity = extra.activity;
  // ORAC renders agent tool activity as cards under the turn and in the live
  // dock, so by default none of it is folded into the chat stream.
  const toolActivity = normalizeToolActivity(extra.toolActivity);
  const turnNumber = Math.max(1, (agent.session.snapshotEvents?.() ?? []).filter(event => event.type === 'turn/start').length);
  const state = registry.stateFor(sessionId, turnNumber);
  const service = ctx.codexBridgeSessions;
  const steerable = typeof service?.steer === 'function';
  const pending = pendingUsers(request.messages).filter(message => !state.sent.has(message.id));

  const startTurn = prompt => {
    const queue = createQueue();
    const controller = new AbortController();
    const signal = AbortSignal.any([controller.signal, lifetime, request.signal].filter(Boolean));
    const turn = {
      queue, controller, signal,
      received: new Map(), usage: null, usageEmitted: false,
      settled: false, pending: null, gate: null, gateResolve: null,
      yieldRequested: false, failure: null, steerable,
    };
    activity?.startTurn(sessionId, turnNumber, route.provider);
    turn.run = Promise.resolve().then(() => route.run({
      sessionId,
      workspace: agent.session.header.cwd,
      model: request.model,
      reasoningEffort: request.reasoningEffort,
      signal,
      ...prompt,
    }, {
      emit: event => queue.push(event),
      ...interactions(ctx, agent, route.name, activity),
    })).catch(error => { turn.failure = error; }).finally(() => {
      turn.settled = true;
      queue.close();
    });
    return turn;
  };

  // Tool progress in the LLM stream is display-only. Emitting DSH tool-call blocks
  // would execute the same operation again after the external agent has already performed it.
  // Rich tool cards and diff previews are served separately through ORAC's activity store.
  let index = -1;
  let block;
  let messageId;
  const endBlock = () => ({ type: 'block-end', index, block });

  async function* pump(turn) {
    for (;;) {
      const step = await nextStepEvent(turn);
      if (step.kind !== 'event') {
        if (block) { yield endBlock(); block = undefined; }
        return step.kind === 'yield' ? 'yielded' : 'ended';
      }
      const event = step.value;
      if (event.type === 'usage') {
        const cacheRead = event.usage.cacheReadTokens ?? event.usage.cachedInputTokens;
        turn.usage = {
          inputTokens: event.usage.inputTokens,
          outputTokens: event.usage.outputTokens,
          ...(event.usage.totalTokens ? { totalTokens: event.usage.totalTokens } : {}),
          ...(cacheRead ? { cacheReadTokens: cacheRead } : {}),
        };
        continue;
      }
      if (event.type === 'turn-diff') {
        activity?.recordTurnDiff?.(sessionId, turnNumber, event.patch);
        continue;
      }
      if (event.type === 'title') {
        maybeApplyTitle(agent, event.title);
        continue;
      }
      let delta = event.text;
      let type = event.type === 'text' ? 'text' : 'reasoning';
      if (event.type === 'tool') {
        activity?.recordTool(sessionId, turnNumber, route.provider, event);
        if (toolActivity === 'off') continue;
        if (event.statusChanged === false) continue;
        const label = toolStates[event.status];
        if (!label) continue;
        delta = '\n' + event.name + ' · ' + label + '\n';
        if (toolActivity === 'text') type = 'text';
      } else if (event.type === 'text') {
        // A completed item repeats the full answer. Its deltas may be split
        // across several blocks by concurrent progress notifications.
        const prior = turn.received.get(event.id) ?? '';
        if (event.complete) {
          if (!event.text.startsWith(prior)) {
            if (messageId === event.id && block?.text === prior) block.text = event.text;
            continue;
          }
          delta = event.text.slice(prior.length);
        }
        if (!delta) continue;
        turn.received.set(event.id, prior + delta);
      } else if (!delta) continue;
      if (block?.type !== type || (type === 'text' && messageId !== event.id)) {
        if (block) yield endBlock();
        messageId = event.id;
        block = { type, text: '' };
        yield { type: 'block-start', index: ++index, blockType: type };
      }
      block.text += delta;
      yield { type: type === 'text' ? 'text-delta' : 'reasoning-delta', index, text: delta };
    }
  }

  let outcome = 'aborted';
  let yielded = false;
  let lastTurn = null;
  try {
    for (;;) {
      let turn = state.turn;
      if (turn) {
        // A splice that produced this step is resolved below; later ones wake it.
        turn.yieldRequested = false;
      } else {
        const trigger = pending.at(-1) ?? latestUser(request.messages);
        const prompt = await promptOf(ctx, request, route, lifetime, trigger);
        // A refused steer or a non-text batch is re-delivered as one fresh turn;
        // keep the earlier text messages in order rather than dropping them.
        const earlier = pending.slice(0, -1).filter(isSteerableUser)
          .map(message => cleanUserText(messageText(message))).filter(text => text.trim());
        if (earlier.length) prompt.text = [...earlier, prompt.text].filter(Boolean).join('\n\n');
        if (!prompt.text && !prompt.images.length && !prompt.files.length) {
          throw new Error('没有可发送给 ' + route.name + ' 的内容。');
        }
        pending.forEach(message => state.sent.add(message.id));
        pending.length = 0;
        turn = startTurn(prompt);
        state.turn = turn;
      }
      lastTurn = turn;
      if (pending.length && state.turn === turn) {
        // The harness claimed new user input while a remote turn is alive.
        if (steerable && !turn.settled && !turn.signal.aborted && pending.every(isSteerableUser)) {
          const texts = pending.map(message => cleanUserText(messageText(message))).filter(text => text.trim());
          if (texts.length) {
            try {
              await service.steer(sessionId, texts);
              pending.forEach(message => state.sent.add(message.id));
              pending.length = 0;
            } catch (error) {
              if (turn.signal.aborted || lifetime?.aborted) throw error;
              // An ambiguous timeout must not silently duplicate the steer RPC.
              if (isUncertainSteerError(error)) throw error;
              // A definite refusal (turn ended, older Codex): consume the
              // running turn first, then deliver these as a new turn below.
            }
          }
        }
      }
      const result = yield* pump(turn);
      if (result === 'yielded') {
        yielded = true;
        turn.yielded = true;
        yield { type: 'finish', reason: { kind: 'stop' } };
        return;
      }
      if (turn.signal.aborted) throw turn.signal.reason ?? new Error('已停止。');
      if (turn.failure) throw turn.failure;
      if (turn.usage && !turn.usageEmitted) {
        turn.usageEmitted = true;
        yield { type: 'usage', usage: turn.usage };
      }
      state.turn = null;
      if (!pending.length) break;
      // The remote turn ended before the steer was accepted; the next loop
      // iteration sends the same messages as a fresh turn in this step.
    }
    outcome = 'completed';
    yield { type: 'finish', reason: { kind: 'stop' } };
  } catch (error) {
    if (!(request.signal?.aborted || lifetime?.aborted)) outcome = 'error';
    throw error;
  } finally {
    if (!yielded) {
      if (lastTurn) lastTurn.activityClosed = true;
      await activity?.finishTurn(sessionId, turnNumber, outcome, route.errorCode);
    }
  }
}

export function createAgentAdapter(ctx, lifetime, route, extra = {}) {
  const adapter = {
    providerInfo: () => ({ id: route.provider, name: route.name }),
    providerRetryPolicy: () => undefined,
    listModels: route.listModels,
    resolveModel: route.resolveModel,
    async prepareCall(provider, id) {
      return { model: await adapter.resolveModel(provider, id), stream: request => adapter.stream(request) };
    },
    async *stream(request) {
      try {
        if (request.purpose !== undefined) {
          // As for MiniMax, keep title and compaction prompts off the working thread.
          const fallback = await ctx.agentDefaultModel.currentSelection();
          if (!fallback || [CODEX, MINIMAX, ANTIGRAVITY, CLAUDE_CODE, CODEX_CLI, OPENCODE].includes(fallback.provider) || String(fallback.provider ?? '').startsWith('acp:')) {
            throw new Error('未配置 DSH 辅助模型。');
          }
          const { reasoningEffort, ...rest } = request;
          yield* ctx.llm.stream({ ...rest, ...fallback });
          return;
        }
        // Mid-turn steering needs an injectable remote session and a DSH host
        // that delivers steering at a step boundary. Older bridges keep the
        // original one-step-per-turn path.
        if (route.steer === true && extra.steerRegistry && typeof ctx.codexBridgeSessions?.steer === 'function') {
          yield* streamSteerableTurn(ctx, request, lifetime, route, extra, extra.steerRegistry);
        } else {
          yield* streamTurn(ctx, request, lifetime, route, extra);
        }
      } catch (error) {
        const aborted = request.signal?.aborted || lifetime?.aborted;
        yield { type: 'finish', reason: {
          kind: aborted ? 'aborted' : 'error',
          failure: {
            code: aborted ? 'ABORTED' : route.errorCode,
            message: aborted ? '已停止。' : (error?.message || String(error)),
          },
        } };
      }
    },
  };
  return adapter;
}

// session.selectModel persists the global default as well. Bind the new agent
// directly after validating its native DSH workspace and the advertised model.
const selecting = new WeakSet();

async function bind(ctx, options, body) {
  const { sessionId, workspaceId } = body ?? {};
  if (!sessionId || typeof sessionId !== 'string') throw new Error('缺少 DSH 会话。');
  const agent = ctx.agents.get(sessionId);
  const check = () => {
    const workspace = typeof workspaceId === 'string' && ctx.workspaceRegistry.get(workspaceId);
    if (!agent || ctx.agents.get(sessionId) !== agent
      || (!(options.allowNoWorkspace && workspaceId === undefined)
        && (!workspace || !workspace.sessionIds.includes(sessionId) || agent.session.header.cwd !== workspace.path))
      || agent.session.snapshotEvents().some(event => event.type === 'turn/start')) {
      throw new Error('只能在所选工作区的新会话中启用 ' + options.name + '。');
    }
    if (typeof agent.model?.select !== 'function' && typeof ctx.agents?.selectForNextRequest !== 'function') {
      throw new Error('当前 DSH 版本不支持独立的会话模型，请更新 DSH。');
    }
  };
  check();
  if (selecting.has(agent)) throw new Error('正在设置此会话的助手。');
  selecting.add(agent);
  try {
    const chosen = await options.model(body);
    const model = typeof chosen === 'string' ? chosen : chosen.model;
    const reasoningEffort = typeof body?.effort === 'string' && body.effort ? body.effort
      : (typeof chosen === 'object' ? chosen.reasoningEffort : undefined);
    const selection = {
      provider: options.provider,
      model,
      ...(reasoningEffort ? { reasoningEffort } : {}),
    };
    await ctx.llm.resolveCallConfig(selection);
    check();
    await options.prepare?.({
      sessionId,
      workspace: agent.session.header.cwd,
      profileId: body.profileId,
      ...(body.mode !== undefined ? { mode: body.mode } : {}),
    });
    check();
    if (typeof agent.model?.select === 'function') agent.model.select(selection);
    else ctx.agents.selectForNextRequest(agent, selection);
  } finally {
    selecting.delete(agent);
  }
}

export function registerPicker(ctx, options) {
  ctx.effect(() => ctx.connection.fetch.register({
    path: '/api/dsh-orac/' + options.path, methods: ['GET', 'POST'], requestBody: 'buffered',
    async fetch(request) {
      const headers = { 'Cache-Control': 'no-store' };
      try {
        if (request.method === 'GET') {
          const info = await options.describe(new URL(request.url).searchParams);
          return Response.json({ ok: true, ...info }, { headers });
        }
        if (!/^application\/json(?:\s*;|$)/i.test(request.headers.get('content-type') ?? '')) {
          throw new Error('Expected JSON.');
        }
        const raw = await request.text();
        if (raw.length > 4096) throw new Error('Request too large.');
        await bind(ctx, options, JSON.parse(raw));
        return Response.json({ ok: true }, { headers });
      } catch (error) {
        return Response.json({ ok: false, error: error.message }, { status: 400, headers });
      }
    },
  }));
}

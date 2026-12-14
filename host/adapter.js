/**
 * `minimax-code` model route backed by a live `mcode acp` session.
 *
 * The route is duck-typed against the harness `LlmAdapter` contract: one
 * MiniMax Code session carries the provider's own history and tools, so the
 * adapter forwards only the newest user turn and replays the answer as
 * reasoning + text deltas. Harness tool schemas are intentionally ignored:
 * MiniMax Code executes its own tools inside its own process, so its tool
 * activity is recorded in ORAC's activity store (rendered as turn-end tool
 * cards) instead of being folded into the model's reasoning text.
 */

import { readFileBlock, readImageBlock } from './attachments.js';
import { cleanUserText } from './session-store.js';
import { blocksText, usageOf } from './turns.js';

export const PROVIDER = 'minimax-code';
export const PROVIDER_NAME = 'MiniMax Code';

const EFFORT_VALUES = ['low', 'medium', 'high', 'xhigh', 'max'];
const CATALOG_TTL_MS = 30 * 60 * 1000;
const MAX_PROMPT_BLOCKS = 8;

/** Error shape the harness understands: a code plus a human-readable message. */
/**
 * Turn an account-level failure MiniMax reports verbatim into something a
 * reader can act on, keeping the original line first.
 * @param {string} message - failure text from the ACP turn.
 * @returns the message with guidance appended when it is recognizable.
 */
export function friendlyFailure(message) {
  const text = String(message ?? '');
  if (/insufficient balance|余额不足|quota exceeded|no credits/i.test(text)) {
    return `${text}\n\nMiniMax 账号额度不足：MiniMax-M4 需要单独额度，请在模型选择器里切到 MiniMax-M3.1-Flash。`;
  }
  return text;
}

function adapterError(message, code) {
  const error = new Error(message);
  error.code = code;
  return error;
}

function capitalize(value) {
  return value.charAt(0).toUpperCase() + value.slice(1);
}

/** Map one ACP model entry onto the adapter's cached model description. */
function describeModel(entry) {
  const meta = entry?._meta?.['minimax-code/model'] ?? {};
  const thinking = meta.thinking ?? {};
  const efforts = Array.isArray(thinking.effortOptions)
    ? thinking.effortOptions.filter((value) => EFFORT_VALUES.includes(value))
    : [];
  return {
    id: String(entry.modelId),
    name: typeof entry.name === 'string' && entry.name.length > 0 ? entry.name : String(entry.modelId),
    description: typeof entry.description === 'string' ? entry.description : undefined,
    efforts,
    defaultEffort: EFFORT_VALUES.includes(thinking.defaultEffort) ? thinking.defaultEffort : undefined,
    contextWindow: typeof meta.contextLimit === 'number' ? meta.contextLimit : undefined,
  };
}

/** Feed agent notifications into a streaming adapter. */
export function createQueue() {
  const items = [];
  let wake = null;
  let closed = false;
  return {
    push(item) {
      items.push(item);
      if (wake !== null) {
        const resume = wake;
        wake = null;
        resume();
      }
    },
    close() {
      closed = true;
      if (wake !== null) {
        const resume = wake;
        wake = null;
        resume();
      }
    },
    async next() {
      while (items.length === 0) {
        if (closed) return { done: true, value: undefined };
        await new Promise((resolve) => { wake = resolve; });
      }
      return { done: false, value: items.shift() };
    },
  };
}

/**
 * Build the model adapter registered under the `minimax-code` provider route.
 *
 * @param {object} options
 * @param {import('./acp.js').AcpClient} options.acp
 * @param {import('./store.js').PluginStore} options.store
 * @param {(message: string) => void} [options.log]
 * @param {() => Promise<{ provider: string, model: string }>} options.defaultSelection
 * @param {(options: any) => AsyncIterable<any>} options.delegateStream
 */
export function createAdapter(options) {
  const { acp, store, log } = options;
  /** `off` (default): tool activity only reaches ORAC's turn cards. */
  const toolActivity = normalizeToolActivity(options.toolActivity);
  let catalog = Array.isArray(store.catalog?.models) ? store.catalog.models : [];
  let currentModelId = typeof store.catalog?.currentModelId === 'string' ? store.catalog.currentModelId : null;
  let catalogFetchedAt = typeof store.catalog?.fetchedAt === 'number' ? store.catalog.fetchedAt : 0;
  let catalogPromise = null;
  /** DSH session id -> mcode session id */
  const bindings = new Map();
  /** mcode session id -> applied { model, effort } */
  const applied = new Map();
  /** DSH session id -> serialized prompt chain */
  const chains = new Map();

  for (const [mcodeSessionId, record] of Object.entries(store.mirrors)) {
    if (record?.dshSessionId !== undefined) bindings.set(record.dshSessionId, mcodeSessionId);
  }

  const findMirror = (dshSessionId) => {
    const known = bindings.get(dshSessionId);
    if (known !== undefined) return store.mirrorOf(known);
    for (const [mcodeSessionId, record] of Object.entries(store.mirrors)) {
      if (record?.dshSessionId === dshSessionId) {
        bindings.set(dshSessionId, mcodeSessionId);
        return store.mirrorOf(mcodeSessionId);
      }
    }
    return undefined;
  };

  /** Hydrate the cached catalog once the async PluginStore finishes loading. */
  function hydrateCatalog() {
    if (catalog.length > 0) return;
    if (!Array.isArray(store.catalog?.models) || store.catalog.models.length === 0) return;
    catalog = store.catalog.models;
    if (typeof store.catalog.currentModelId === 'string') currentModelId = store.catalog.currentModelId;
    if (typeof store.catalog.fetchedAt === 'number') catalogFetchedAt = store.catalog.fetchedAt;
  }

  /** Refresh the model catalog from a real session response. */
  async function fetchCatalog(force) {
    hydrateCatalog();
    if (!force && catalog.length > 0 && Date.now() - catalogFetchedAt < CATALOG_TTL_MS) return catalog;
    if (catalogPromise !== null) return catalogPromise;
    catalogPromise = (async () => {
      await acp.initialize();
      // A fresh session reports the account's own defaults; resuming an
      // arbitrary stored session would report that session's last model.
      const created = await acp.newSession({ cwd: options.catalogCwd ?? process.env.HOME ?? '/tmp' });
      const response = created;
      if (typeof created?.sessionId === 'string') {
        void acp.closeSession(created.sessionId).catch(() => {});
      }
      const list = Array.isArray(response?.models?.availableModels) ? response.models.availableModels : [];
      const prevKey = JSON.stringify(catalog);
      catalog = list.map(describeModel);
      if (typeof response?.models?.currentModelId === 'string') currentModelId = response.models.currentModelId;
      if (currentModelId === null) currentModelId = catalog[0]?.id ?? null;
      catalogFetchedAt = Date.now();
      store.catalog = { models: catalog, currentModelId, fetchedAt: catalogFetchedAt };
      void store.save();
      if (JSON.stringify(catalog) !== prevKey) {
        try { options.onCatalogChange?.(); } catch { /* ignore */ }
      }
      return catalog;
    })().finally(() => {
      catalogPromise = null;
    });
    return catalogPromise;
  }

  /**
   * MiniMax session ids already attached to the current ACP child process.
   * A resume is only needed after the child restarts: it is one extra
   * round-trip per turn otherwise.
   */
  const attached = new Map();

  /** Resolve (or create) the MiniMax Code session behind one DSH session. */
  async function ensureSession(dshSessionId, cwd) {
    const mirror = findMirror(dshSessionId);
    if (mirror !== undefined) {
      const mcodeSessionId = mirror.mcodeSessionId;
      if (attached.get(mcodeSessionId) === acp.generation) {
        return { mcodeSessionId, cwd: mirror.cwd ?? cwd, resumed: true };
      }
      try {
        const resumed = await acp.resumeSession({ sessionId: mcodeSessionId, cwd: mirror.cwd ?? cwd });
        attached.set(mcodeSessionId, acp.generation);
        return {
          mcodeSessionId,
          cwd: mirror.cwd ?? cwd,
          resumed: true,
          currentModelId: typeof resumed?.models?.currentModelId === 'string' ? resumed.models.currentModelId : undefined,
        };
      } catch (error) {
        log?.('[minimax-code] resume failed, starting a fresh MiniMax session: '
          + (error instanceof Error ? error.message : String(error)));
      }
    }
    const created = await acp.newSession({ cwd });
    const mcodeSessionId = String(created.sessionId);
    store.remember(mcodeSessionId, {
      mcodeSessionId,
      dshSessionId,
      cwd,
      importedTurns: 0,
      live: true,
    });
    bindings.set(dshSessionId, mcodeSessionId);
    applied.delete(mcodeSessionId);
    attached.set(mcodeSessionId, acp.generation);
    return {
      mcodeSessionId,
      cwd,
      resumed: false,
      currentModelId: typeof created?.models?.currentModelId === 'string' ? created.models.currentModelId : undefined,
    };
  }

  /** Apply the requested model and reasoning effort to the MiniMax session. */
  async function applyControls(mcodeSessionId, modelId, reasoningEffort, sessionModelId) {
    const previous = applied.get(mcodeSessionId) ?? {};
    const effort = mapEffort(reasoningEffort, modelId);
    if (previous.model === undefined && typeof sessionModelId === 'string') previous.model = sessionModelId;
    if (previous.permission === undefined && typeof options.permissionMode === 'string') {
      try {
        await acp.setConfigOption(mcodeSessionId, 'permissionMode', options.permissionMode);
      } catch (error) {
        log?.('[minimax-code] permissionMode failed: ' + (error instanceof Error ? error.message : String(error)));
      }
    }
    if (previous.model !== modelId) {
      try {
        await acp.setModel(mcodeSessionId, modelId);
      } catch (error) {
        log?.('[minimax-code] set_model failed: ' + (error instanceof Error ? error.message : String(error)));
      }
    }
    if (effort !== undefined && previous.effort !== effort) {
      try {
        await acp.setConfigOption(mcodeSessionId, 'thinkingEffort', effort);
      } catch (error) {
        log?.('[minimax-code] thinkingEffort failed: ' + (error instanceof Error ? error.message : String(error)));
      }
    }
    applied.set(mcodeSessionId, { model: modelId, effort, permission: options.permissionMode });
  }

  function mapEffort(reasoningEffort, modelId) {
    if (typeof reasoningEffort !== 'string') {
      const entry = catalog.find((candidate) => candidate.id === modelId);
      return entry?.defaultEffort;
    }
    if (reasoningEffort === 'off' || reasoningEffort === 'minimal') return 'low';
    return EFFORT_VALUES.includes(reasoningEffort) ? reasoningEffort : undefined;
  }

  function serialize(dshSessionId, task) {
    const previous = chains.get(dshSessionId) ?? Promise.resolve();
    const next = previous.then(task, task);
    const tail = next.catch(() => {}).finally(() => {
      if (chains.get(dshSessionId) === tail) chains.delete(dshSessionId);
    });
    chains.set(dshSessionId, tail);
    return next;
  }

  const adapter = {
    providerInfo(provider) {
      return { id: provider, name: PROVIDER_NAME };
    },

    providerRetryPolicy() {
      return undefined;
    },

    cachedModels() {
      hydrateCatalog();
      return catalog.map((entry) => ({
        provider: PROVIDER,
        id: entry.id,
        name: entry.name,
        ...(entry.description === undefined ? {} : { description: entry.description }),
        inputModalities: ['text', 'image'],
      }));
    },

    async listModels(_provider, callOptions) {
      const models = await fetchCatalog(callOptions?.force === true);
      return models.map((entry) => ({
        provider: PROVIDER,
        id: entry.id,
        name: entry.name,
        ...(entry.description === undefined ? {} : { description: entry.description }),
        inputModalities: ['text', 'image'],
      }));
    },

    /** The model MiniMax Code itself considers current; a safe mirror default. */
    async defaultModelId() {
      try {
        await fetchCatalog(false);
      } catch (error) {
        log?.('[minimax-code] model discovery failed: ' + (error instanceof Error ? error.message : String(error)));
      }
      return currentModelId ?? catalog[0]?.id ?? null;
    },

    async resolveModel(_provider, model) {
      const models = await fetchCatalog(false);
      const entry = models.find((candidate) => candidate.id === model) ?? models[0];
      const id = entry?.id ?? model;
      return {
        provider: PROVIDER,
        id,
        name: entry?.name ?? id,
        ...(entry?.description === undefined ? {} : { description: entry.description }),
        inputModalities: ['text', 'image'],
        ...(entry?.contextWindow === undefined ? {} : { context: { contextWindow: entry.contextWindow } }),
        ...(entry === undefined || entry.efforts.length === 0
          ? {}
          : {
            reasoning: {
              efforts: entry.efforts.map((value) => ({ id: value, name: capitalize(value) })),
              ...(entry.defaultEffort === undefined ? {} : { defaultEffort: entry.defaultEffort }),
            },
          }),
      };
    },

    async prepareCall(provider, model, signal) {
      const resolved = await adapter.resolveModel(provider, model, signal);
      return {
        model: resolved,
        stream: (request) => adapter.stream(request),
      };
    },

    /** Stream one MiniMax Code answer as harness chunks. */
    async *stream(request) {
      if (request.purpose !== undefined) {
        yield* delegate(request);
        return;
      }
      const dshSessionId = request.sessionId === undefined ? '' : String(request.sessionId);
      if (dshSessionId.length === 0) throw adapterError('MiniMax Code needs a session-bound request.', 'NO_SESSION');
      if (request.signal?.aborted === true) throw adapterError('Request aborted.', 'ABORTED');

      const blocks = await promptBlocks(request.messages, options.attachments?.(), request.signal);
      if (blocks.length === 0) throw adapterError('The request carries no user text to forward.', 'EMPTY_PROMPT');

      const queue = createQueue();
      const activity = options.activity;
      const turnNumber = typeof options.turnNumberOf === 'function' ? options.turnNumberOf(dshSessionId) : 1;
      activity?.startTurn(dshSessionId, turnNumber, PROVIDER);
      let result = null;
      let failure = null;
      const promptPromise = serialize(dshSessionId, async () => {
        const cwd = await resolveCwd(dshSessionId, request, options.sessionCwd);
        const session = await ensureSession(dshSessionId, cwd);
        await applyControls(session.mcodeSessionId, request.model, request.reasoningEffort, session.currentModelId);
        const releaseBusy = options.onTurnStart?.(session.mcodeSessionId, dshSessionId, request.signal);
        try {
          return await acp.prompt({
            sessionId: session.mcodeSessionId,
            blocks,
            signal: request.signal,
            onUpdate: (update) => {
              queue.push(update);
            },
          });
        } finally {
          releaseBusy?.();
        }
      });
      const settled = promptPromise.then(
        (value) => { result = value; },
        (error) => { failure = error; },
      ).finally(() => { queue.close(); });

      let index = -1;
      let open = null;
      let buffer = '';
      try {
        while (true) {
          const item = await queue.next();
          if (item.done === true) break;
          const update = item.value;
          const kind = update.sessionUpdate;
          if (kind === 'agent_thought_chunk' || kind === 'agent_message_chunk') {
            const text = String(update.content?.text ?? '');
            if (text.length === 0) continue;
            const type = kind === 'agent_thought_chunk' ? 'reasoning' : 'text';
            if (open !== type) {
              if (open !== null) yield { type: 'block-end', index, block: { type: open, text: buffer } };
              index += 1;
              buffer = '';
              open = type;
              yield { type: 'block-start', index, blockType: type };
            }
            buffer += text;
            yield type === 'reasoning'
              ? { type: 'reasoning-delta', index, text }
              : { type: 'text-delta', index, text };
            continue;
          }
          if (kind === 'tool_call' || kind === 'tool_call_update') {
            if (activity) recordMiniMaxTool(activity, dshSessionId, turnNumber, update);
            // ORAC renders tool activity as cards under the turn, so the chat
            // stream carries none of it by default. `toolActivity` restores the
            // old inline form for anyone who wants it.
            if (toolActivity === 'off') continue;
            const line = toolLine(update);
            if (line === null) continue;
            const target = toolActivity === 'text' ? 'text' : 'reasoning';
            if (open !== target) {
              if (open !== null) yield { type: 'block-end', index, block: { type: open, text: buffer } };
              index += 1;
              buffer = '';
              open = target;
              yield { type: 'block-start', index, blockType: target };
            }
            buffer += line;
            yield target === 'text'
              ? { type: 'text-delta', index, text: line }
              : { type: 'reasoning-delta', index, text: line };
          }
        }
        if (open !== null) {
          yield { type: 'block-end', index, block: { type: open, text: buffer } };
          open = null;
        }
        await settled;
        if (request.signal?.aborted === true) {
          yield { type: 'finish', reason: { kind: 'aborted', failure: { message: 'Stopped.', code: 'ABORTED' } } };
          return;
        }
        if (failure !== null) {
          yield {
            type: 'finish',
            reason: {
              kind: 'error',
              failure: {
                message: friendlyFailure(failure instanceof Error ? failure.message : String(failure)),
                code: typeof failure?.code === 'string' ? String(failure.code) : 'MINIMAX_CODE_ERROR',
              },
            },
          };
          return;
        }
        const usage = usageOf(result?.usage ?? {});
        if (usage.inputTokens > 0 || usage.outputTokens > 0) yield { type: 'usage', usage };
        yield { type: 'finish', reason: { kind: 'stop' } };
      } finally {
        if (open !== null) {
          // The consumer stopped early: cancel the remote turn so MiniMax Code
          // does not keep the session busy.
          try {
            const mirror = findMirror(dshSessionId);
            if (mirror?.mcodeSessionId !== undefined) acp.cancel(mirror.mcodeSessionId);
          } catch {
            // ignore cancellation failures during teardown
          }
        }
        queue.close();
        await Promise.race([
          settled,
          new Promise((resolve) => {
            const timer = setTimeout(resolve, 500);
            timer.unref?.();
          }),
        ]);
        await activity?.finishTurn(
          dshSessionId,
          turnNumber,
          open !== null || request.signal?.aborted === true ? 'aborted' : failure !== null ? 'error' : 'completed',
        );
      }
    },
  };

  async function* delegate(request) {
    const selection = await options.defaultSelection();
    if (selection === null || selection === undefined
      || selection.provider === PROVIDER
      || selection.provider === 'codex-bridge'
      || selection.provider === 'antigravity-cli'
      || selection.provider === 'claude-code-cli'
      || selection.provider === 'codex-cli'
      || String(selection.provider ?? '').startsWith('acp:')) {
      throw adapterError('No auxiliary model is available for this request.', 'NO_AUXILIARY_MODEL');
    }
    const rest = { ...request };
    delete rest.reasoningEffort;
    yield* options.delegateStream({
      ...rest,
      provider: selection.provider,
      model: selection.model,
    });
  }

  return adapter;
}

/** Validate the `toolActivity` option: where, if anywhere, tool traces stream. */
export function normalizeToolActivity(value) {
  return value === 'reasoning' || value === 'text' ? value : 'off';
}

/** Render one tool notification as one reasoning line. */
function toolLine(update) {
  const kind = update.sessionUpdate;
  const name = typeof update.name === 'string' && update.name.length > 0 ? update.name : 'tool';
  const title = typeof update.title === 'string' ? update.title : '';
  if (kind === 'tool_call') return '\n⏺ ' + name + (title.length > 0 ? ' · ' + title : '') + '\n';
  const status = typeof update.status === 'string' ? update.status : undefined;
  if (status === 'completed' || status === 'failed') return '  ↳ ' + status + '\n';
  return null;
}

function recordMiniMaxTool(activity, sessionId, turnNumber, update) {
  const states = { pending: 'running', in_progress: 'running', completed: 'completed', failed: 'failed' };
  const diffItem = Array.isArray(update.content) ? update.content.find(item => item?.type === 'diff') : undefined;
  const rawCmd = update.rawInput?.command ?? update.rawInput?.CommandLine ?? update.input?.command;
  const targetPath = diffItem?.path ?? update.locations?.[0]?.path ?? update.rawInput?.path ?? update.rawInput?.file_path;
  const outputParts = [];
  if (Array.isArray(update.content)) {
    for (const item of update.content) {
      if (item?.type === 'content' && typeof item.content?.text === 'string') outputParts.push(item.content.text);
      else if (typeof item?.text === 'string') outputParts.push(item.text);
    }
  }
  if (typeof update.rawOutput === 'string' && update.rawOutput.trim()) outputParts.push(update.rawOutput);
  const name = [update.name, update.title].filter(v => typeof v === 'string' && v.trim()).join(' · ') || 'tool';
  activity.recordTool(sessionId, turnNumber, PROVIDER, {
    id: update.toolCallId,
    name,
    kind: update.kind,
    status: states[update.status] ?? (update.sessionUpdate === 'tool_call' ? 'running' : undefined),
    command: typeof rawCmd === 'string' ? rawCmd : undefined,
    path: typeof targetPath === 'string' ? targetPath : undefined,
    output: outputParts.join('\n') || undefined,
    diff: diffItem ? { path: diffItem.path || targetPath || '', before: diffItem.oldText, after: diffItem.newText } : undefined,
  });
}

/**
 * Build the ACP prompt blocks for the newest user request.
 *
 * The harness may append a trailing user message that only carries context
 * notices (system reminders, agent context). MiniMax Code keeps its own
 * context, so those wrappers are stripped and the newest message that still
 * holds real text is forwarded.
 */
async function promptBlocks(messages, attachments, signal) {
  for (let i = messages.length - 1; i >= 0; i -= 1) {
    const message = messages[i];
    if (message?.role !== 'user') continue;
    // Context contributions (time sampling, injected notices) are durable user
    // events too, but they are not something the operator typed.
    const kind = message?.source?.kind;
    if (typeof kind === 'string' && kind !== 'user') continue;
    const content = Array.isArray(message.content) ? message.content : [];
    const texts = [];
    const images = [];
    const files = [];
    for (const block of content) {
      if (block?.type === 'text' && typeof block.text === 'string') texts.push(block.text);
      else if (block?.type === 'image') {
        const resolved = await readImageBlock(attachments, block, signal);
        if (resolved?.kind === 'image') {
          images.push({ type: 'image', mimeType: resolved.image.mimeType, data: resolved.image.data });
        } else if (resolved?.kind === 'text') {
          texts.push(resolved.text);
        }
      } else if (block?.type === 'file') {
        const resolved = await readFileBlock(attachments, block, signal);
        if (resolved) texts.push(resolved);
        else files.push('file');
      }
    }
    const raw = texts.join('\n');
    const cleaned = cleanUserText(raw);
    // An attachment-only message is a real request too, so it counts.
    if (cleaned.length === 0 && images.length === 0) continue;
    const blocks = [];
    const text = cleaned.length > 0 ? cleaned : raw;
    if (text.length > 0) blocks.push({ type: 'text', text });
    if (files.length > 0) {
      blocks.push({ type: 'text', text: `(${files.length} file attachment(s) are not forwarded to MiniMax Code.)` });
    }
    // Keep the prompt first and only spend the remaining slots on images: a
    // question with many screenshots must not lose its text.
    const room = Math.max(0, MAX_PROMPT_BLOCKS - blocks.length);
    blocks.push(...images.slice(-room));
    return blocks;
  }
  return [];
}

/** Best-effort workspace directory for a request that has no mirror record. */
async function resolveCwd(dshSessionId, request, sessionCwd) {
  try {
    const stored = await sessionCwd?.(dshSessionId);
    if (typeof stored === 'string' && stored.length > 0) return stored;
  } catch {
    // fall through to the remaining hints
  }
  for (const message of request.messages ?? []) {
    if (typeof message?.cwd === 'string') return message.cwd;
  }
  return process.cwd();
}

/** Text of one message list, for diagnostics and tests. */
export function messageText(messages) {
  return blocksText(Array.isArray(messages) ? messages : []);
}

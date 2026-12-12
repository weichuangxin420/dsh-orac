/**
 * Minimal Agent Client Protocol (ACP v1) client over stdio.
 *
 * Talks newline-delimited JSON-RPC 2.0 to `mcode acp` or `agy acp`. Only the surface this
 * plugin needs is implemented: session create/load/resume/list/close, prompt
 * with streamed `session/update` notifications, cancellation, and the
 * select-style configuration options (model, thinking effort, permission mode).
 */

import { spawn } from 'node:child_process';
import path from 'node:path';

const MAX_LINE_BYTES = 8 * 1024 * 1024;
const DEFAULT_TIMEOUT_MS = 30_000;
const MAX_BUFFER_BYTES = 64 * 1024 * 1024;

/** Error carrying the JSON-RPC code reported by the agent, when there was one. */
export class AcpError extends Error {
  constructor(message, code, data) {
    super(message);
    this.name = 'AcpError';
    this.code = code;
    this.data = data;
  }
}

/** One live ACP child process with request/notification routing. */
export class AcpClient {
  #options;
  #child = null;
  #generation = 0;
  #buffer = '';
  #nextId = 1;
  #pending = new Map();
  #sinks = new Map();
  #initializeResult = null;
  #initializing = null;
  #name;

  /**
   * @param {object} options
   * @param {string} options.command executable name or absolute path
   * @param {string} [options.name] name used in diagnostics
   * @param {string[]} [options.arguments]
   * @param {string} [options.cwd]
   * @param {Record<string, string>} [options.env] extra environment entries
   * @param {(line: string) => void} [options.log]
   * @param {(method: string, params: unknown) => Promise<unknown>} [options.onRequest]
   * @param {(error: Error | null) => void} [options.onExit]
   */
  constructor(options) {
    this.#options = options;
    this.#name = options.name ?? 'mcode';
  }

  get running() {
    return this.#child !== null && this.#child.exitCode === null;
  }

  get initializeResult() {
    return this.#initializeResult;
  }

  get pid() {
    return this.#child?.pid ?? null;
  }

  /** Monotonic counter of child spawns; a change means every session is gone. */
  get generation() {
    return this.#generation;
  }

  /** Spawn the child process if it is not running. */
  start() {
    if (this.running) return;
    this.#generation += 1;
    this.#buffer = '';
    const env = { ...process.env, ...this.#options.env };
    if (typeof this.#options.command === 'string' && path.isAbsolute(this.#options.command)) {
      const binDir = path.dirname(this.#options.command);
      const currentPath = env.PATH ?? '';
      const segments = currentPath.split(path.delimiter).filter(Boolean);
      if (!segments.includes(binDir)) {
        env.PATH = currentPath ? binDir + path.delimiter + currentPath : binDir;
      }
    }
    const child = spawn(this.#options.command, this.#options.arguments ?? ['acp'], {
      cwd: this.#options.cwd ?? undefined,
      env,
      stdio: ['pipe', 'pipe', 'pipe'],
    });
    this.#child = child;
    child.stdout.setEncoding('utf8');
    child.stdout.on('data', (chunk) => { if (this.#child === child) this.#onData(chunk); });
    child.stderr.setEncoding('utf8');
    child.stderr.on('data', (chunk) => {
      this.#options.log?.('[' + this.#name + ' stderr] ' + String(chunk).slice(0, 4000));
    });
    // Failed spawns may never emit "exit". A delayed event from a retired
    // process must not reject requests belonging to its replacement.
    const fail = error => {
      if (this.#child !== child) return;
      this.#child = null;
      this.#initializeResult = null;
      this.#initializing = null;
      for (const entry of this.#pending.values()) entry.reject(error);
      this.#pending.clear();
      this.#sinks.clear();
      if (child.pid && child.exitCode === null && child.signalCode === null) child.kill('SIGTERM');
      this.#options.onExit?.(error);
    };
    child.on('error', fail);
    child.stdin.on('error', fail);
    child.on('close', (code, signal) => fail(new AcpError(
      this.#name + ' acp exited (' + String(code ?? signal) + ')', 'ACP_EXITED')));
  }

  /** Terminate the child process and reject every in-flight request. */
  stop() {
    const child = this.#child;
    this.#child = null;
    this.#initializeResult = null;
    this.#initializing = null;
    if (child !== null && child.exitCode === null) {
      try {
        child.stdin.end();
      } catch {
        // ignore a pipe that is already gone
      }
      child.kill('SIGTERM');
      setTimeout(() => {
        if (child.exitCode === null) child.kill('SIGKILL');
      }, 2_000).unref?.();
    }
    const error = new AcpError(this.#name + ' acp stopped', 'ACP_STOPPED');
    for (const entry of this.#pending.values()) entry.reject(error);
    this.#pending.clear();
    this.#sinks.clear();
  }

  /**
   * Perform the ACP handshake once per child process.
   * @returns {Promise<any>} the agent's initialize result
   */
  async initialize() {
    if (this.#initializeResult !== null) return this.#initializeResult;
    if (this.#initializing) return this.#initializing;
    this.start();
    const child = this.#child;
    this.#initializing = this.request('initialize', {
      protocolVersion: 1,
      clientCapabilities: {
        fs: { readTextFile: false, writeTextFile: false },
        terminal: false,
      },
    });
    try {
      const result = await this.#initializing;
      if (child === this.#child) this.#initializeResult = result;
      return result;
    } finally {
      if (child === this.#child) this.#initializing = null;
    }
  }

  /**
   * Send one JSON-RPC request.
   * @param {string} method
   * @param {unknown} params
   * @param {{ timeoutMs?: number }} [options] `timeoutMs: 0` disables the deadline
   */
  async request(method, params, options = {}) {
    if (!this.running) throw new AcpError(this.#name + ' acp is not running', 'ACP_NOT_RUNNING');
    const timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;
    const id = this.#nextId++;
    const promise = new Promise((resolve, reject) => {
      const timer = timeoutMs > 0
        ? setTimeout(() => {
          this.#pending.delete(id);
          reject(new AcpError(method + ' timed out after ' + String(timeoutMs) + 'ms', 'ACP_TIMEOUT'));
        }, timeoutMs)
        : null;
      this.#pending.set(id, {
        resolve: (value) => { if (timer !== null) clearTimeout(timer); resolve(value); },
        reject: (error) => { if (timer !== null) clearTimeout(timer); reject(error); },
      });
    });
    try {
      this.#write({ jsonrpc: '2.0', id, method, params });
    } catch (error) {
      const entry = this.#pending.get(id);
      if (entry !== undefined) {
        this.#pending.delete(id);
        entry.reject(error);
      }
    }
    return promise;
  }

  /**
   * Send one JSON-RPC notification (no response expected).
   * @param {string} method
   * @param {unknown} params
   */
  notify(method, params) {
    if (!this.running) return;
    this.#write({ jsonrpc: '2.0', method, params });
  }

  /**
   * Create a session.
   * @param {{ cwd: string, mcpServers?: unknown[], model?: string }} params
   */
  newSession(params) {
    return this.request('session/new', {
      cwd: params.cwd,
      mcpServers: params.mcpServers ?? [],
      ...(params.model === undefined ? {} : { model: params.model }),
    });
  }

  /**
   * Resume a stored session without replaying its history.
   * @param {{ sessionId: string, cwd: string, mcpServers?: unknown[] }} params
   */
  resumeSession(params) {
    return this.request('session/resume', {
      sessionId: params.sessionId,
      cwd: params.cwd,
      mcpServers: params.mcpServers ?? [],
    });
  }

  /**
   * Load a stored session, replaying its history as `session/update` notifications.
   * @param {{ sessionId: string, cwd: string }} params
   * @param {(update: any) => void} onUpdate
   */
  async loadSession(params, onUpdate) {
    const sink = (update) => onUpdate(update);
    this.#sinks.set(params.sessionId, [...(this.#sinks.get(params.sessionId) ?? []), sink]);
    try {
      return await this.request('session/load', {
        sessionId: params.sessionId,
        cwd: params.cwd,
        mcpServers: [],
      }, { timeoutMs: 120_000 });
    } finally {
      this.#removeSink(params.sessionId, sink);
    }
  }

  /** List stored sessions, optionally restricted to one workspace directory. */
  listSessions(options = {}) {
    return this.request('session/list', options.cwd === undefined ? {} : { cwd: options.cwd });
  }

  /** Close one session's runtime state (the stored session is kept). */
  closeSession(sessionId) {
    return this.request('session/close', { sessionId });
  }

  /** Change one select-style configuration option (`model`, `thinkingEffort`, `permissionMode`). */
  setConfigOption(sessionId, configId, value) {
    return this.request('session/set_config_option', { sessionId, configId, value });
  }

  /** Switch the model of one session. */
  setModel(sessionId, modelId) {
    return this.request('session/set_model', { sessionId, modelId });
  }

  /** Switch the session mode (`default` or `plan`). */
  setMode(sessionId, modeId) {
    return this.request('session/set_mode', { sessionId, modeId });
  }

  /** Ask the agent to cancel the running turn. */
  cancel(sessionId) {
    this.notify('session/cancel', { sessionId });
  }

  /**
   * Send one prompt and stream its updates.
   * @param {object} params
   * @param {string} params.sessionId
   * @param {Array<{ type: string, text?: string, data?: string, mimeType?: string }>} params.blocks
   * @param {AbortSignal} [params.signal]
   * @param {(update: any) => void} [params.onUpdate]
   * @returns {Promise<any>} the prompt result (stopReason, usage, `_meta`)
   */
  async prompt(params) {
    params.signal?.throwIfAborted();
    const sink = (update) => params.onUpdate?.(update);
    this.#sinks.set(params.sessionId, [...(this.#sinks.get(params.sessionId) ?? []), sink]);
    const abort = () => {
      this.cancel(params.sessionId);
    };
    params.signal?.addEventListener('abort', abort, { once: true });
    try {
      return await this.request('session/prompt', {
        sessionId: params.sessionId,
        prompt: params.blocks,
      }, { timeoutMs: 0 });
    } finally {
      params.signal?.removeEventListener('abort', abort);
      this.#removeSink(params.sessionId, sink);
    }
  }

  #removeSink(sessionId, sink) {
    const list = this.#sinks.get(sessionId);
    if (list === undefined) return;
    const next = list.filter((entry) => entry !== sink);
    if (next.length === 0) this.#sinks.delete(sessionId);
    else this.#sinks.set(sessionId, next);
  }

  #write(message) {
    const child = this.#child;
    if (child === null || child.exitCode !== null) return;
    child.stdin.write(JSON.stringify(message) + '\n');
  }

  #onData(chunk) {
    this.#buffer += chunk;
    if (this.#buffer.length > MAX_BUFFER_BYTES) {
      this.#buffer = '';
      this.#options.log?.('[' + this.#name + '] dropped oversized stdout buffer');
      return;
    }
    let index = this.#buffer.indexOf('\n');
    while (index >= 0) {
      const line = this.#buffer.slice(0, index).trim();
      this.#buffer = this.#buffer.slice(index + 1);
      if (line.length > 0) this.#onLine(line);
      index = this.#buffer.indexOf('\n');
    }
  }

  #onLine(line) {
    if (line.length > MAX_LINE_BYTES) {
      this.#options.log?.('[' + this.#name + '] dropped oversized JSON-RPC line');
      return;
    }
    let message;
    try {
      message = JSON.parse(line);
    } catch {
      this.#options.log?.('[' + this.#name + '] non-JSON stdout line: ' + line.slice(0, 300));
      return;
    }
    if (message === null || typeof message !== 'object') return;
    if (message.id !== undefined && (message.result !== undefined || message.error !== undefined)) {
      const entry = this.#pending.get(message.id);
      if (entry === undefined) return;
      this.#pending.delete(message.id);
      if (message.error !== undefined) {
        const detail = message.error;
        entry.reject(new AcpError(
          typeof detail?.message === 'string' ? detail.message : 'JSON-RPC error',
          detail?.code,
          detail?.data,
        ));
      } else {
        entry.resolve(message.result);
      }
      return;
    }
    if (message.method === undefined) return;
    if (message.id !== undefined) {
      void this.#answerRequest(message);
      return;
    }
    const params = message.params;
    const sessionId = typeof params?.sessionId === 'string' ? params.sessionId : undefined;
    const sinks = sessionId === undefined ? undefined : this.#sinks.get(sessionId);
    if (sinks === undefined) return;
    const update = params?.update;
    if (update === undefined) return;
    for (const sink of [...sinks]) {
      try {
        sink(update);
      } catch (error) {
        this.#options.log?.('[' + this.#name + '] update sink failed: ' + (error instanceof Error ? error.message : String(error)));
      }
    }
  }

  async #answerRequest(message) {
    const child = this.#child;
    try {
      const result = await this.#options.onRequest?.(message.method, message.params);
      if (child !== this.#child) return;
      this.#write({
        jsonrpc: '2.0',
        id: message.id,
        result: result ?? { outcome: { outcome: 'cancelled' } },
      });
    } catch (error) {
      if (child !== this.#child) return;
      this.#write({
        jsonrpc: '2.0',
        id: message.id,
        error: { code: -32603, message: error instanceof Error ? error.message : String(error) },
      });
    }
  }
}

/**
 * Small durable state file for the plugin: which MiniMax Code session backs
 * which DSH session, how many turns were already mirrored, and the last
 * catalog snapshot used for model discovery.
 */

import { randomUUID } from 'node:crypto';
import { mkdir, readFile, rename, rm, writeFile } from 'node:fs/promises';
import path from 'node:path';

const VERSION = 1;

function emptyState() {
  return {
    version: VERSION,
    /** mcode session id -> mirror record */
    mirrors: {},
    /** last successful ACP model catalog */
    catalog: null,
  };
}

/** Atomic JSON state file under the DSH profile directory. */
export class PluginStore {
  #file;
  #state;
  #writing = null;
  #pending = null;

  constructor(file, state) {
    this.#file = file;
    this.#state = state;
  }

  /**
   * Load the state file, falling back to an empty state.
   * @param {string} directory profile-owned plugin directory
   */
  static async load(directory) {
    const file = path.join(directory, 'state.json');
    try {
      const parsed = JSON.parse(await readFile(file, 'utf8'));
      const state = emptyState();
      if (parsed !== null && typeof parsed === 'object') {
        if (parsed.version === VERSION) {
          if (parsed.mirrors !== null && typeof parsed.mirrors === 'object') state.mirrors = parsed.mirrors;
          if (parsed.catalog !== null && typeof parsed.catalog === 'object') state.catalog = parsed.catalog;
        }
      }
      return new PluginStore(file, state);
    } catch {
      return new PluginStore(file, emptyState());
    }
  }

  get mirrors() {
    return this.#state.mirrors;
  }

  get catalog() {
    return this.#state.catalog;
  }

  set catalog(value) {
    this.#state.catalog = value;
  }

  /** Record the DSH session mirroring one mcode session. */
  remember(mcodeSessionId, record) {
    this.#state.mirrors[mcodeSessionId] = { ...record, updatedAt: Date.now() };
    void this.save();
  }

  /** Look up the mirror record of one mcode session. */
  mirrorOf(mcodeSessionId) {
    return this.#state.mirrors[mcodeSessionId];
  }

  /** Drop a mirror record. */
  forget(mcodeSessionId) {
    if (this.#state.mirrors[mcodeSessionId] === undefined) return;
    delete this.#state.mirrors[mcodeSessionId];
    void this.save();
  }

  /** Flush the current state to disk, coalescing concurrent writes without losing later updates. */
  save() {
    if (this.#writing !== null) {
      if (this.#pending === null) {
        this.#pending = this.#writing.then(() => {
          this.#pending = null;
          return this.save();
        });
      }
      return this.#pending;
    }
    const payload = JSON.stringify(this.#state, null, 2);
    const run = (async () => {
      const temporary = this.#file + '.' + randomUUID() + '.tmp';
      try {
        await mkdir(path.dirname(this.#file), { recursive: true, mode: 0o700 });
        await writeFile(temporary, payload, { mode: 0o600, flag: 'wx' });
        await rename(temporary, this.#file);
      } catch {
        // A state file that cannot be written must not break conversations.
      } finally {
        await rm(temporary, { force: true }).catch(() => {});
        if (this.#writing === run) this.#writing = null;
      }
    })();
    this.#writing = run;
    return run;
  }
}

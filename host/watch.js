/**
 * Session-store watcher: the mirror pass runs on a timer, but a conversation
 * finished in a terminal should show up in DSH within seconds. This watches the
 * `mcode` session store and settles a burst of writes into one callback.
 *
 * Only the two files a mirror pass reads matter, so unrelated churn in the
 * store (locks, temp files, logs) never triggers a pass.
 */
import { watch } from 'node:fs';

/** Paths whose change can alter what a mirror pass sees. */
const RELEVANT = /(?:^|[/\\])(?:messages\.jsonl|manifest\.json)$/u;

/**
 * Watch one session store.
 * @param {string} root - absolute session-store directory.
 * @param {() => void} onSettle - called once per settled burst of relevant writes.
 * @param {{ debounceMs?: number, log?: (line: string) => void }} [options]
 * @returns {{ close: () => void, active: boolean }} handle; `active` is false when the platform refused a recursive watch.
 */
export function watchSessionStore(root, onSettle, options = {}) {
  const debounceMs = Number.isFinite(options.debounceMs) ? Number(options.debounceMs) : 2500;
  const log = typeof options.log === 'function' ? options.log : () => {};
  let timer = null;
  let closed = false;
  let watcher;
  try {
    watcher = watch(root, { recursive: true, persistent: false }, (_event, filename) => {
      if (closed) return;
      if (typeof filename === 'string' && filename.length > 0 && !RELEVANT.test(filename)) return;
      if (timer !== null) return;
      timer = setTimeout(() => {
        timer = null;
        if (closed) return;
        try { onSettle(); } catch (error) {
          log('[dsh-orac] watched sync failed: ' + (error instanceof Error ? error.message : String(error)));
        }
      }, debounceMs);
      timer.unref?.();
    });
    watcher.on('error', (error) => {
      log('[dsh-orac] session watch stopped: ' + (error instanceof Error ? error.message : String(error)));
      close();
    });
  } catch (error) {
    log('[dsh-orac] session watch unavailable: ' + (error instanceof Error ? error.message : String(error)));
    return { close: () => {}, active: false };
  }

  function close() {
    closed = true;
    if (timer !== null) {
      clearTimeout(timer);
      timer = null;
    }
    try { watcher.close(); } catch { /* already closed */ }
  }

  return { close, active: true };
}

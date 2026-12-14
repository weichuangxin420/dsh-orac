/**
 * Shared CLI executable discovery, atomic JSON persistence, and child process
 * termination helpers used across ORAC's local agent routes.
 */

import { randomUUID } from 'node:crypto';
import { accessSync, constants, readdirSync, statSync } from 'node:fs';
import { mkdir, rename, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

const SEMVER = /^v?(\d+)(?:\.(\d+))?(?:\.(\d+))?/u;

/** Sort Node/CLI version directory names numerically descending (e.g. v25.8.0 > v24.0.0 > v9.9.0). */
export function compareSemverDesc(left, right) {
  const a = SEMVER.exec(String(left));
  const b = SEMVER.exec(String(right));
  if (a && b) {
    for (let i = 1; i <= 3; i += 1) {
      const diff = Number(b[i] ?? 0) - Number(a[i] ?? 0);
      if (diff !== 0) return diff;
    }
  } else if (a) {
    return -1;
  } else if (b) {
    return 1;
  }
  return String(right).localeCompare(String(left));
}

export function nvmBinDirs() {
  const dirs = [];
  try {
    const nvmRoot = path.join(os.homedir(), '.nvm', 'versions', 'node');
    for (const version of readdirSync(nvmRoot).sort(compareSemverDesc)) {
      dirs.push(path.join(nvmRoot, version, 'bin'));
    }
  } catch {
    // nvm is optional
  }
  return dirs;
}

export function isExecutableFile(file) {
  try {
    accessSync(file, constants.X_OK);
    return statSync(file).isFile();
  } catch {
    return false;
  }
}

/**
 * Locate an executable by explicit path/name or across PATH, ~/.local/bin,
 * optional nvm bin directories, and standard Homebrew/system paths.
 */
export function findExecutable(configured, defaultNames = [], { includeNvm = true } = {}) {
  const names = typeof configured === 'string' && configured.trim()
    ? [configured.trim()]
    : (Array.isArray(defaultNames) ? defaultNames : [defaultNames]).filter(Boolean);
  if (!names.length) return undefined;
  const folders = [
    ...String(process.env.PATH ?? '').split(path.delimiter),
    path.join(os.homedir(), '.local', 'bin'),
    ...(includeNvm ? nvmBinDirs() : []),
    '/opt/homebrew/bin',
    '/usr/local/bin',
  ];
  const files = [];
  for (const name of names) {
    if (path.isAbsolute(name)) {
      files.push(name);
    } else {
      for (const folder of folders) {
        if (path.isAbsolute(folder)) files.push(path.join(folder, name));
      }
    }
  }
  return files.find(isExecutableFile);
}

/** Atomically write a JSON file with owner-only permissions. */
export async function saveJsonAtomic(file, value) {
  await mkdir(path.dirname(file), { recursive: true, mode: 0o700 });
  const temp = file + '.' + randomUUID() + '.tmp';
  try {
    await writeFile(temp, JSON.stringify(value), { mode: 0o600, flag: 'wx' });
    await rename(temp, file);
  } finally {
    await rm(temp, { force: true }).catch(() => {});
  }
}

/** Gracefully stop a child process via stdin EOF + SIGTERM, escalating to SIGKILL after graceMs. */
export function terminateChild(child, graceMs = 2_000) {
  if (!child || child.exitCode !== null) return;
  try { child.stdin?.end(); } catch { /* ignore broken pipe */ }
  try { child.kill('SIGTERM'); } catch { /* ignore already-exited */ }
  const timer = setTimeout(() => {
    if (child.exitCode === null && child.signalCode === null) {
      try { child.kill('SIGKILL'); } catch { /* ignore */ }
    }
  }, graceMs);
  timer.unref?.();
}

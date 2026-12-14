import { execFile } from 'node:child_process';
import { readdir, stat } from 'node:fs/promises';
import path from 'node:path';
import { findAntigravity } from './antigravity.js';
import { findClaudeCode } from './claude-code.js';
import { findCodexCli } from './codex-cli.js';

export function cliVersion(bin) {
  if (!bin) return null;
  return new Promise(resolve => {
    const env = { ...process.env };
    if (path.isAbsolute(bin)) env.PATH = path.dirname(bin) + path.delimiter + (env.PATH || '');
    const child = execFile(bin, ['--version'], {
      timeout: 4000, maxBuffer: 16_384, windowsHide: true, env,
    }, (error, stdout, stderr) => {
      // Never send a CLI banner, environment or raw stderr to the page.
      resolve(error ? null : (stdout + stderr).match(/\bv?(\d+\.\d+(?:\.\d+)?(?:-[\w.]+)?)/u)?.[1] ?? null);
    });
    child.stdin?.on('error', () => {});
    child.stdin?.end();
  });
}

async function sizeOf(file) {
  try { return (await stat(file)).size; } catch { return 0; }
}

export async function diagnostics({ command, config, directory, activity, bridge }) {
  const bins = {
    mcode: command, agy: findAntigravity(config.antigravityCommand),
    claude: findClaudeCode(config.claudeCodeCommand), codex: findCodexCli(config.codexCliCommand),
  };
  const versions = await Promise.all(Object.entries(bins).map(async ([name, bin]) => [name, await cliVersion(bin)]));
  const dir = path.join(directory, 'activity');
  const entries = await readdir(dir, { withFileTypes: true }).catch(() => []);
  let activityBytes = 0;
  for (const entry of entries) {
    if (entry.isFile() && entry.name.endsWith('.json')) activityBytes += await sizeOf(path.join(dir, entry.name));
  }
  let catalogBytes = 0;
  for (const folder of ['antigravity', 'claude-code', 'codex-cli']) {
    catalogBytes += await sizeOf(path.join(directory, folder, 'catalog.json'));
  }
  return {
    versions: Object.fromEntries(versions), activityBytes, catalogBytes, sessions: activity.size(),
    lastFailure: activity.lastFailure(), node: process.version,
    bridge: bridge ? {
      version: bridge.version ?? null, compatible: Number.isInteger(bridge.apiVersion) && bridge.apiVersion >= 1 && typeof bridge.refreshQuota === 'function',
      ...bridge.diagnostics?.(),
    } : null,
  };
}

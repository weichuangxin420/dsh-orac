/**
 * Bounded Myers/LCS unified diff generator for tool approvals and code-change cards.
 * Zero external dependencies; degrades cleanly on very large files without blocking.
 */

const MAX_LCS_CELLS = 260_000;
const MAX_PREVIEW_LINES = 160;
const MAX_PREVIEW_CHARS = 12_000;

function splitLines(text) {
  if (typeof text !== 'string' || text.length === 0) return [];
  const normalized = text.replace(/\r\n/gu, '\n');
  const lines = normalized.split('\n');
  if (lines.length > 0 && lines[lines.length - 1] === '') lines.pop();
  return lines;
}

/** Compute edit ops [{ op: '=' | '-' | '+', line }] between two line arrays. */
function diffOps(oldLines, newLines) {
  let prefix = 0;
  const minLen = Math.min(oldLines.length, newLines.length);
  while (prefix < minLen && oldLines[prefix] === newLines[prefix]) prefix += 1;

  let suffix = 0;
  while (
    suffix < minLen - prefix
    && oldLines[oldLines.length - 1 - suffix] === newLines[newLines.length - 1 - suffix]
  ) {
    suffix += 1;
  }

  const a = oldLines.slice(prefix, oldLines.length - suffix);
  const b = newLines.slice(prefix, newLines.length - suffix);

  const ops = [];
  for (let i = 0; i < prefix; i += 1) ops.push({ op: '=', line: oldLines[i] });

  if (a.length === 0) {
    for (const line of b) ops.push({ op: '+', line });
  } else if (b.length === 0) {
    for (const line of a) ops.push({ op: '-', line });
  } else if (a.length * b.length > MAX_LCS_CELLS) {
    // Coarse replacement when the changed slice is huge.
    for (const line of a) ops.push({ op: '-', line });
    for (const line of b) ops.push({ op: '+', line });
  } else {
    const m = a.length;
    const n = b.length;
    const width = n + 1;
    const dp = new Int32Array((m + 1) * width);
    for (let i = m - 1; i >= 0; i -= 1) {
      const row = i * width;
      const nextRow = (i + 1) * width;
      for (let j = n - 1; j >= 0; j -= 1) {
        if (a[i] === b[j]) dp[row + j] = dp[nextRow + j + 1] + 1;
        else {
          const down = dp[nextRow + j];
          const right = dp[row + j + 1];
          dp[row + j] = down >= right ? down : right;
        }
      }
    }
    let i = 0;
    let j = 0;
    while (i < m && j < n) {
      if (a[i] === b[j]) {
        ops.push({ op: '=', line: a[i] });
        i += 1;
        j += 1;
      } else if (dp[(i + 1) * width + j] >= dp[i * width + j + 1]) {
        ops.push({ op: '-', line: a[i] });
        i += 1;
      } else {
        ops.push({ op: '+', line: b[j] });
        j += 1;
      }
    }
    while (i < m) { ops.push({ op: '-', line: a[i] }); i += 1; }
    while (j < n) { ops.push({ op: '+', line: b[j] }); j += 1; }
  }

  for (let i = oldLines.length - suffix; i < oldLines.length; i += 1) {
    ops.push({ op: '=', line: oldLines[i] });
  }
  return ops;
}

/**
 * Build a unified diff with line-count statistics and bounded output.
 * @param {string | undefined | null} oldText previous content (undefined/null for new file or unknown)
 * @param {string | undefined | null} newText updated content
 * @param {{ path?: string, context?: number, maxLines?: number, maxChars?: number }} [options]
 */
export function unifiedDiff(oldText, newText, options = {}) {
  const context = options.context ?? 3;
  const maxLines = options.maxLines ?? MAX_PREVIEW_LINES;
  const maxChars = options.maxChars ?? MAX_PREVIEW_CHARS;
  const file = options.path || '';

  const hasBefore = typeof oldText === 'string';
  const hasAfter = typeof newText === 'string';
  if (!hasBefore && !hasAfter) return null;

  if (!hasBefore) {
    const newLines = splitLines(newText);
    const out = [];
    if (file) out.push(`+++ ${file}`);
    out.push(`@@ -0,0 +1,${newLines.length} @@`);
    let truncated = false;
    let chars = out.join('\n').length;
    for (const line of newLines) {
      const rendered = '+' + line;
      if (out.length >= maxLines || chars + rendered.length + 1 > maxChars) {
        truncated = true;
        break;
      }
      out.push(rendered);
      chars += rendered.length + 1;
    }
    if (truncated) out.push('…（差异内容过长，已截断）');
    return { path: file, text: out.join('\n'), added: newLines.length, removed: 0, truncated };
  }

  const oldLines = splitLines(oldText);
  const newLines = splitLines(hasAfter ? newText : '');
  const ops = diffOps(oldLines, newLines);

  let added = 0;
  let removed = 0;
  const changedIndexes = [];
  for (let idx = 0; idx < ops.length; idx += 1) {
    if (ops[idx].op === '+') { added += 1; changedIndexes.push(idx); }
    else if (ops[idx].op === '-') { removed += 1; changedIndexes.push(idx); }
  }

  if (changedIndexes.length === 0) {
    return { path: file, text: file ? `--- ${file}\n+++ ${file}\n（无文本差异）` : '（无文本差异）', added: 0, removed: 0, truncated: false };
  }

  // Group nearby changes into hunks with `context` lines on each side.
  const ranges = [];
  for (const idx of changedIndexes) {
    const start = Math.max(0, idx - context);
    const end = Math.min(ops.length - 1, idx + context);
    const prev = ranges[ranges.length - 1];
    if (prev && start <= prev[1] + 1) prev[1] = Math.max(prev[1], end);
    else ranges.push([start, end]);
  }

  // Precompute 1-based line coordinates before each op.
  const oldPos = new Int32Array(ops.length + 1);
  const newPos = new Int32Array(ops.length + 1);
  let oi = 1;
  let ni = 1;
  for (let idx = 0; idx < ops.length; idx += 1) {
    oldPos[idx] = oi;
    newPos[idx] = ni;
    if (ops[idx].op !== '+') oi += 1;
    if (ops[idx].op !== '-') ni += 1;
  }
  oldPos[ops.length] = oi;
  newPos[ops.length] = ni;

  const out = [];
  if (file) {
    out.push(`--- ${file}`);
    out.push(`+++ ${file}`);
  }
  let truncated = false;
  let chars = out.join('\n').length;

  const push = (line) => {
    if (out.length >= maxLines || chars + line.length + 1 > maxChars) {
      truncated = true;
      return false;
    }
    out.push(line);
    chars += line.length + 1;
    return true;
  };

  for (const [start, end] of ranges) {
    let oldCount = 0;
    let newCount = 0;
    for (let idx = start; idx <= end; idx += 1) {
      if (ops[idx].op !== '+') oldCount += 1;
      if (ops[idx].op !== '-') newCount += 1;
    }
    const oldStart = oldCount === 0 ? Math.max(0, oldPos[start] - 1) : oldPos[start];
    const newStart = newCount === 0 ? Math.max(0, newPos[start] - 1) : newPos[start];
    if (!push(`@@ -${oldStart},${oldCount} +${newStart},${newCount} @@`)) break;
    for (let idx = start; idx <= end; idx += 1) {
      const prefix = ops[idx].op === '=' ? ' ' : ops[idx].op;
      if (!push(prefix + ops[idx].line)) break;
    }
    if (truncated) break;
  }

  if (truncated) out.push('…（差异内容过长，已截断）');
  return { path: file, text: out.join('\n'), added, removed, truncated };
}

// Only an aggregate turn patch can describe the net result of successive
// edits. Count hunk content, including source lines beginning with +++/---.
export function turnFileStats(patch) {
  if (typeof patch !== 'string' || patch.length > 4_000_000) return undefined;
  if (!patch.trim()) return [];
  const files = [];
  let oldPath, file, inHunk = false;
  const filename = raw => {
    let value = raw.split('\t')[0];
    if (value.startsWith('"')) {
      try {
        value = JSON.parse(value.replace(/\\([0-7]{3})/gu, (_, oct) => String.fromCharCode(parseInt(oct, 8))));
        if (/^[\x00-\xff]*$/u.test(value)) value = Buffer.from(value, 'latin1').toString('utf8');
      } catch { return null; }
    }
    return value === '/dev/null' ? null : value.replace(/^[ab]\//u, '');
  };
  for (const line of patch.split(/\r?\n/u)) {
    if (line.startsWith('diff --git ')) {
      inHunk = false;
      file = oldPath = null;
    } else if (!inHunk && line.startsWith('--- ')) {
      oldPath = filename(line.slice(4));
    } else if (!inHunk && line.startsWith('+++ ')) {
      const path = filename(line.slice(4)) || oldPath;
      if (!path || files.length >= 500) return undefined;
      file = { path, added: 0, removed: 0 };
      files.push(file);
    } else if (line.startsWith('@@ ')) {
      if (!file) return undefined;
      inHunk = true;
    } else if (inHunk && line.startsWith('+')) file.added++;
    else if (inHunk && line.startsWith('-')) file.removed++;
  }
  return files.length ? files : undefined;
}

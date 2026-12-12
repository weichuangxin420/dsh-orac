import { test } from 'node:test';
import assert from 'node:assert/strict';

import { unifiedDiff } from '../host/diff.js';

test('unifiedDiff computes accurate hunks and line counts for edits', () => {
  const before = ['line 1', 'line 2', 'line 3', 'line 4', 'line 5'].join('\n') + '\n';
  const after = ['line 1', 'line 2', 'line THREE', 'line 4', 'line 5', 'line 6'].join('\n') + '\n';
  const diff = unifiedDiff(before, after, { path: 'src/app.js', context: 1 });
  assert.equal(diff.added, 2);
  assert.equal(diff.removed, 1);
  assert.equal(diff.truncated, false);
  assert.match(diff.text, /--- src\/app\.js/);
  assert.match(diff.text, /\+\+\+ src\/app\.js/);
  assert.match(diff.text, /@@ -2,4 \+2,5 @@/);
  assert.match(diff.text, /-line 3/);
  assert.match(diff.text, /\+line THREE/);
  assert.match(diff.text, /\+line 6/);
});

test('unifiedDiff handles new files, unchanged files, and bounded truncation', () => {
  const created = unifiedDiff(undefined, 'alpha\nbeta\n', { path: 'new.txt' });
  assert.equal(created.added, 2);
  assert.equal(created.removed, 0);
  assert.match(created.text, /\+\+\+ new\.txt/);
  assert.match(created.text, /\+alpha/);

  const same = unifiedDiff('same\n', 'same\n', { path: 'a.txt' });
  assert.equal(same.added, 0);
  assert.equal(same.removed, 0);
  assert.match(same.text, /无文本差异/);

  const huge = Array.from({ length: 200 }, (_, i) => `row-${i}`).join('\n');
  const clipped = unifiedDiff('', huge, { path: 'big.txt', maxLines: 20 });
  assert.equal(clipped.truncated, true);
  assert.equal(clipped.added, 200);
  assert.match(clipped.text, /已截断/);
});

import assert from 'node:assert/strict';
import test from 'node:test';
import { compareSemverDesc } from '../host/cli-utils.js';

test('compareSemverDesc orders Node versions numerically rather than lexicographically', () => {
  const versions = ['v9.11.2', 'v20.19.0', 'v22.19.0', 'v25.8.0', 'v24.1.0', 'v8.17.0'];
  const sorted = [...versions].sort(compareSemverDesc);
  assert.deepEqual(sorted, ['v25.8.0', 'v24.1.0', 'v22.19.0', 'v20.19.0', 'v9.11.2', 'v8.17.0']);
});

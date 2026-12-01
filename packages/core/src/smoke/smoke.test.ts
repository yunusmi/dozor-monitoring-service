import { test } from 'node:test';
import assert from 'node:assert/strict';
import { greet } from './index.ts';
import type { Named } from './index.ts';

test('TypeScript with type-only imports runs without a build step', () => {
  const who: Named = { name: 'core' };
  assert.equal(greet(who), 'dozor:core');
});

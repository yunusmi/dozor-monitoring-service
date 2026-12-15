// Shard 0 of the gate tests (T-190); the tests themselves are in gate.cases.mjs, the other shards in gate.<k>.test.mjs.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readdirSync, readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { SHARDS } from './gate.cases.mjs?shard=0/6';

test('the gate test shards cover every test exactly once', () => {
  const dir = dirname(fileURLToPath(import.meta.url));
  const seen = [];
  for (const f of readdirSync(dir).filter((n) => /^gate(\.\d+)?\.test\.mjs$/.test(n))) {
    const specs = [...readFileSync(join(dir, f), 'utf8').matchAll(/gate\.cases\.mjs\?shard=(\d+)\/(\d+)/g)];
    assert.equal(specs.length, 1, `${f} imports exactly one shard`);
    const [, i, n] = specs[0];
    assert.equal(Number(n), SHARDS, `${f} uses ${SHARDS} shards`);
    seen.push(Number(i));
  }
  assert.deepEqual(seen.sort((a, b) => a - b), Array.from({ length: SHARDS }, (_, i) => i));
});

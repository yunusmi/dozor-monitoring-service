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
    const src = readFileSync(join(dir, f), 'utf8');
    // Only a real import line counts (a commented-out one must not), and every mention must be that line.
    const specs = [...src.matchAll(/^import (?:\{ SHARDS \} from )?'\.\/gate\.cases\.mjs\?shard=(\d+)\/(\d+)';\r?$/gm)];
    assert.equal(specs.length, 1, `${f} imports exactly one shard`);
    const needle = ['gate.cases.mjs', 'shard='].join('?'); // built, so this line is not a mention itself
    assert.equal(src.split(needle).length - 1, 1, `${f} mentions one shard only, in its import`);
    const [, i, n] = specs[0];
    assert.equal(Number(n), SHARDS, `${f} uses ${SHARDS} shards`);
    seen.push(Number(i));
  }
  assert.deepEqual(seen.sort((a, b) => a - b), Array.from({ length: SHARDS }, (_, i) => i));
});

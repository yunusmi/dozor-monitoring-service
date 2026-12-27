import assert from 'node:assert/strict';
import { readFileSync, readdirSync, existsSync } from 'node:fs';
import { test } from 'node:test';

test('the distribution includes the MIT grant, notice and disclaimer', () => {
  const license = readFileSync('LICENSE', 'utf8').replace(/\s+/g, ' ').trim();
  assert.match(license, /^MIT License Copyright \(c\) 2026 Dozor contributors /);
  assert.match(license, /Permission is hereby granted, free of charge/);
  assert.match(license, /use, copy, modify, merge, publish, distribute, sublicense, and\/or sell/);
  assert.match(license, /included in all copies or substantial portions/);
  assert.match(license, /THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY/);
  assert.match(license, /OTHER DEALINGS IN THE SOFTWARE\.$/);
});

test('the root and each workspace declare MIT', () => {
  const files = ['package.json', 'e2e/package.json'];
  for (const dir of ['apps', 'packages']) {
    for (const name of readdirSync(dir)) {
      const file = dir + '/' + name + '/package.json';
      if (existsSync(file)) files.push(file);
    }
  }
  for (const file of files) assert.equal(JSON.parse(readFileSync(file, 'utf8')).license, 'MIT', file);
});

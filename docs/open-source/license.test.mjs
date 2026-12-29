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

test('Android font and icon notices accompany the root license', () => {
  const font = readFileSync('docs/open-source/Inter-LICENSE.txt', 'utf8');
  assert.match(font, /Copyright 2016 The Inter Project Authors/);
  assert.match(font, /SIL OPEN FONT LICENSE Version 1\.1/);
  assert.match(font, /TERMINATION/);
  const icons = readFileSync('docs/open-source/Phosphor-LICENSE.txt', 'utf8');
  assert.match(icons, /Copyright \(c\) 2020 Phosphor Icons/);
  assert.match(icons, /OTHER DEALINGS IN THE\s+SOFTWARE/);
});

test('GitHub onboarding documents have working local links and describe the actual installer', () => {
  for (const file of ['README.md', 'CONTRIBUTING.md', 'CODE_OF_CONDUCT.md', 'SECURITY.md']) {
    const doc = readFileSync(file, 'utf8');
    for (const [, href] of doc.matchAll(/\]\(([^)#]+)(?:#[^)]*)?\)/g)) {
      if (!/^[a-z]+:/i.test(href)) assert.ok(existsSync(decodeURIComponent(href)), file + ' links to ' + href);
    }
  }
  const readme = readFileSync('README.md', 'utf8');
  const version = /^version=(v[0-9a-z.-]+)$/m.exec(readFileSync('infra/install/install.sh', 'utf8'))?.[1];
  assert.ok(version);
  for (const language of readme.split('## Русская документация')) {
    assert.ok(language.includes(version));
    assert.ok(language.includes('docker login ghcr.io'));
  }
});

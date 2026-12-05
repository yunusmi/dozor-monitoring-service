import { execFileSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, describe, expect, it } from 'vitest';
import { buildOpenApiDocument } from '../build/index.ts';
import { canonicalJson } from '../json/index.ts';
import { FULL_API_FINGERPRINTS, PUBLIC_API_FINGERPRINTS } from '../fingerprints/index.ts';
import { fingerprintSource, parseAudience, serializeDocument, writeDocument } from './index.ts';

const dir = mkdtempSync(join(tmpdir(), 'dozor-openapi-'));
afterAll(() => rmSync(dir, { recursive: true, force: true }));

describe('writing the document', () => {
  it('writes the canonical text, creating the directory', () => {
    const file = join(dir, 'a', 'b', 'public.json');
    const written = writeDocument('public', file);
    const text = readFileSync(written, 'utf8');
    expect(text).toBe(canonicalJson(buildOpenApiDocument({ audience: 'public' })));
    expect(text).toBe(serializeDocument('public'));
    expect(JSON.parse(text)).toHaveProperty('openapi', '3.1.0');
  });

  it('the fingerprint source is the committed file content', () => {
    const source = fingerprintSource();
    for (const l of [...PUBLIC_API_FINGERPRINTS, ...FULL_API_FINGERPRINTS]) expect(source).toContain(JSON.stringify(l));
  });

  it('parses the audience and refuses anything else', () => {
    expect(parseAudience('public')).toBe('public');
    expect(parseAudience('all')).toBe('all');
    expect(() => parseAudience(undefined)).toThrow(/--audience/);
    expect(() => parseAudience('everyone')).toThrow(/--audience/);
  });
});

describe('the script', () => {
  const run = (...args: string[]): string =>
    execFileSync(process.execPath, ['--disable-warning=ExperimentalWarning', '--experimental-strip-types', join(import.meta.dirname, 'cli.ts'), ...args], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });

  it('writes the document to --out', () => {
    const file = join(dir, 'cli', 'all.json');
    run('--audience', 'all', '--out', file);
    expect(readFileSync(file, 'utf8')).toBe(serializeDocument('all'));
  });

  it('exits non-zero without --out or with a bad audience', () => {
    expect(() => run('--audience', 'public')).toThrow(/--out/);
    expect(() => run('--audience', 'x', '--out', join(dir, 'x.json'))).toThrow(/--audience/);
  });
});

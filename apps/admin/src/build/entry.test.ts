// The production entry (main.tsx) must never reach the fake operator API, directly or through any module it imports.
import { existsSync, readFileSync } from 'node:fs';
import { dirname, join, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';

const SRC = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const FAKE = join(SRC, 'api', 'fake.ts');
/** Static imports, re-exports and dynamic imports with a literal specifier. */
const SPECIFIER = /(?:\bfrom\s*|\bimport\s*\(\s*|\bimport\s+)['"]([^'"]+)['"]/g;

function resolveLocal(from: string, specifier: string): string | null {
  if (!specifier.startsWith('.')) return null;
  const base = resolve(dirname(from), specifier);
  for (const candidate of [base, `${base}.ts`, `${base}.tsx`, join(base, 'index.ts'), join(base, 'index.tsx')]) {
    if (/\.(ts|tsx)$/.test(candidate) && existsSync(candidate)) return candidate;
  }
  return null;
}

/** Every local module reachable from `entry`, the entry included. */
function localGraph(entry: string): Set<string> {
  const seen = new Set<string>();
  const queue = [entry];
  while (queue.length > 0) {
    const file = queue.pop();
    if (file === undefined || seen.has(file)) continue;
    seen.add(file);
    for (const match of readFileSync(file, 'utf8').matchAll(SPECIFIER)) {
      const target = resolveLocal(file, match[1] ?? '');
      if (target !== null) queue.push(target);
    }
  }
  return seen;
}

describe('the production entry', () => {
  it('main.tsx does not import api/fake, directly or transitively', () => {
    const graph = localGraph(join(SRC, 'main.tsx'));
    // The crawl works: the real client and the app are in the graph.
    expect(graph.has(join(SRC, 'api', 'http.ts'))).toBe(true);
    expect(graph.has(join(SRC, 'App.tsx'))).toBe(true);
    expect([...graph].map((f) => relative(SRC, f))).not.toContain(relative(SRC, FAKE));
  });

  it('the crawl would see the fake if something imported it (the tests do)', () => {
    expect(localGraph(join(SRC, 'App.test.tsx')).has(FAKE)).toBe(true);
  });
});

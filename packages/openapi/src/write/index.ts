// Writing the document to disk. The API module that would serve it (GET /api/v1/openapi.json) is
// outside this package: it calls `buildOpenApiDocument` + `serializeDocument` once at start and serves the bytes.
import { mkdirSync, writeFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { type Audience, buildOpenApiDocument } from '../build/index.ts';
import { canonicalJson } from '../json/index.ts';

/** The canonical text of the document: sorted keys, two-space indent, trailing newline. */
export function serializeDocument(audience: Audience): string {
  return canonicalJson(buildOpenApiDocument({ audience }));
}

export function writeDocument(audience: Audience, file: string): string {
  const target = resolve(file);
  mkdirSync(dirname(target), { recursive: true });
  writeFileSync(target, serializeDocument(audience), 'utf8');
  return target;
}

export function parseAudience(value: string | undefined): Audience {
  if (value === 'public' || value === 'all') return value;
  throw new Error('--audience must be "public" (API-token endpoints) or "all" (the whole API)');
}

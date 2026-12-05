// The public API as one reviewable list: a contract change that alters the document changes a line here, in the same commit.
// Regenerate: node --experimental-strip-types src/write/cli.ts --fingerprints --out src/fingerprints/index.ts
import { describe, expect, it } from 'vitest';
import { buildOpenApiDocument } from '../build/index.ts';
import { fingerprintLines } from '../fingerprint/index.ts';
import { FULL_API_FINGERPRINTS, PUBLIC_API_FINGERPRINTS } from './index.ts';

describe('API fingerprints', () => {
  it('the public (API token) API matches the committed list', () => {
    expect(fingerprintLines(buildOpenApiDocument({ audience: 'public' }))).toEqual(PUBLIC_API_FINGERPRINTS);
  });
  it('the whole API matches the committed list', () => {
    expect(fingerprintLines(buildOpenApiDocument({ audience: 'all' }))).toEqual(FULL_API_FINGERPRINTS);
  });
  it('the lists are not empty and mention the scopes', () => {
    expect(PUBLIC_API_FINGERPRINTS.some((l) => l.startsWith('services.create POST /services scopes=services:write '))).toBe(true);
    expect(FULL_API_FINGERPRINTS.length).toBeGreaterThan(PUBLIC_API_FINGERPRINTS.length);
  });
});

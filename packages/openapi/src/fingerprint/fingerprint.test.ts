import { describe, expect, it } from 'vitest';
import { buildOpenApiDocument } from '../build/index.ts';
import { type JsonObject, isObject } from '../json/index.ts';
import { fingerprintLines } from './index.ts';

const doc = buildOpenApiDocument({ audience: 'public' });

/** A copy of the document with one request-body property bound changed: what a contract change does. */
function withChange(change: (schema: JsonObject) => void): JsonObject {
  const copy = JSON.parse(JSON.stringify(doc)) as JsonObject;
  const paths = copy['paths'] as Record<string, Record<string, JsonObject>>;
  const op = paths['/services']?.['post'];
  const content = (op?.['requestBody'] as JsonObject)['content'] as Record<string, JsonObject>;
  const schema = content['application/json']?.['schema'];
  if (!isObject(schema)) throw new Error('no schema');
  change(schema);
  return copy;
}

describe('fingerprintLines', () => {
  it('has one line per operation plus the shared parts and the document', () => {
    const lines = fingerprintLines(doc);
    const ops = Object.values(doc['paths'] as JsonObject).flatMap((i) => Object.keys(i as JsonObject));
    expect(lines.length).toBe(ops.length + 6);
    expect(lines.at(-1)).toMatch(/^document [0-9a-f]{8}$/);
    expect(lines).toContain(lines.find((l) => l.startsWith('services.create POST /services scopes=services:write ')));
  });

  it('a changed bound in a body changes that operation line and the document line, and no other operation line', () => {
    const before = fingerprintLines(doc);
    const changed = withChange((s) => {
      const props = s['properties'] as Record<string, JsonObject>;
      const name = props['name'];
      if (name === undefined) throw new Error('no name');
      name['maxLength'] = 7;
    });
    const after = fingerprintLines(changed);
    const diff = after.filter((l) => !before.includes(l));
    expect(diff.map((l) => l.split(' ')[0]).sort()).toEqual(['document', 'services.create']);
  });

  it('a changed scope shows in the line', () => {
    const copy = JSON.parse(JSON.stringify(doc)) as JsonObject;
    const op = ((copy['paths'] as Record<string, Record<string, JsonObject>>)['/services'] ?? {})['post'];
    if (op === undefined) throw new Error('no op');
    op['x-dozor-scopes'] = ['services:write', 'checks:write'];
    expect(fingerprintLines(copy).some((l) => l.includes('scopes=services:write|checks:write'))).toBe(true);
  });

  it('fails on a dangling reference instead of hashing around it', () => {
    const copy = JSON.parse(JSON.stringify(doc)) as JsonObject;
    const op = ((copy['paths'] as Record<string, Record<string, JsonObject>>)['/services'] ?? {})['post'];
    if (op === undefined) throw new Error('no op');
    op['x'] = { $ref: '#/components/schemas/Nope' };
    expect(() => fingerprintLines(copy)).toThrow(/dangling/);
  });
});

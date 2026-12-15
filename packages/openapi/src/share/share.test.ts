import { describe, expect, it } from 'vitest';
import { type Json, type JsonObject, canonicalKey, isObject, shortHashLong } from '../json/index.ts';
import { MIN_SHARED_SIZE, shareSchemas } from './index.ts';

const big: JsonObject = { type: 'object', properties: { value: { type: 'string', description: 'x'.repeat(MIN_SHARED_SIZE) } } };
const opWith = (schema: JsonObject): JsonObject => ({
  operationId: 'o',
  responses: { '200': { description: 'ok', content: { 'application/json': { schema } } } },
});
const at = (v: Json | undefined, key: string): Json | undefined => (isObject(v) ? v[key] : undefined);
const schemaOf = (paths: Record<string, JsonObject>, path: string): Json | undefined =>
  at(at(at(at(at(at(paths[path], 'get'), 'responses'), '200'), 'content'), 'application/json'), 'schema');
const refTo = (name: string): JsonObject => ({ $ref: `#/components/schemas/${name}` });

describe('shareSchemas', () => {
  it('moves a large subtree that occurs twice to components and refers to it', () => {
    const components = new Map<string, Json>();
    const paths = shareSchemas({ '/a': { get: opWith(big) }, '/b': { get: opWith(big) } }, components);
    const names = [...components.keys()];
    expect(names).toEqual([`Shared.${shortHashLong(big)}`]);
    expect(schemaOf(paths, '/a')).toEqual(refTo(names[0] ?? ''));
    expect(schemaOf(paths, '/b')).toEqual(refTo(names[0] ?? ''));
    expect(components.get(names[0] ?? '')).toEqual(big);
  });

  it('leaves a subtree that occurs once, and a small one, inline', () => {
    const components = new Map<string, Json>();
    const small: JsonObject = { type: 'string' };
    const paths = shareSchemas({ '/a': { get: opWith(big) }, '/b': { get: opWith(small) }, '/c': { get: opWith(small) } }, components);
    expect(components.size).toBe(0);
    expect(JSON.stringify(paths['/a'])).toContain('"description":"xxx');
  });

  it('shares a nested repeat inside a body and keeps the result equal in meaning', () => {
    const components = new Map<string, Json>();
    const wrap = (n: string): JsonObject => ({ type: 'object', properties: { [n]: big, other: { type: 'integer' } } });
    const paths = shareSchemas({ '/a': { get: opWith(wrap('one')) }, '/b': { get: opWith(wrap('two')) } }, components);
    expect(components.size).toBe(1);
    const text = JSON.stringify(paths);
    expect(text).toContain('"one":{"$ref"');
    expect(text).toContain('"two":{"$ref"');
  });

  it('does not look inside data keywords (enum, default) that hold something shaped like a schema', () => {
    const components = new Map<string, Json>();
    const data: JsonObject = { type: 'object', default: big, enum: [big] };
    shareSchemas({ '/a': { get: opWith(data) }, '/b': { get: opWith(data) } }, components);
    // Only the whole schema is shared; `big` inside `default` and `enum` is data and is not extracted.
    expect([...components.values()]).toEqual([data]);
  });

  it('is deterministic', () => {
    const run = (): string => {
      const components = new Map<string, Json>();
      const paths = shareSchemas({ '/a': { get: opWith(big) }, '/b': { get: opWith(big) } }, components);
      return JSON.stringify([paths, [...components.entries()]]);
    };
    expect(run()).toBe(run());
  });

  // T-325: the share key was the raw JSON text, so the same schema written with another key order was counted as another one.
  it('counts two subtrees that differ only in key order as one', () => {
    const reordered: JsonObject = { properties: { value: { description: 'x'.repeat(MIN_SHARED_SIZE), type: 'string' } }, type: 'object' };
    const components = new Map<string, Json>();
    const paths = shareSchemas({ '/a': { get: opWith(big) }, '/b': { get: opWith(reordered) } }, components);
    expect(components.size).toBe(1);
    expect(canonicalKey(components.get([...components.keys()][0] ?? '') ?? null)).toBe(canonicalKey(big));
    expect(schemaOf(paths, '/a')).toEqual(schemaOf(paths, '/b'));
  });

  // T-325 regression: a description or a format is meaning; subtrees that differ only there must never be merged.
  it('keeps subtrees that differ only in description apart', () => {
    const other: JsonObject = { type: 'object', properties: { value: { type: 'string', description: 'y'.repeat(MIN_SHARED_SIZE) } } };
    const components = new Map<string, Json>();
    const paths = shareSchemas({ '/a': { get: opWith(big) }, '/b': { get: opWith(other) }, '/c': { get: opWith(big) }, '/d': { get: opWith(other) } }, components);
    expect(components.size).toBe(2);
    expect(schemaOf(paths, '/a')).toEqual(schemaOf(paths, '/c'));
    expect(schemaOf(paths, '/b')).toEqual(schemaOf(paths, '/d'));
    expect(schemaOf(paths, '/a')).not.toEqual(schemaOf(paths, '/b'));
    const target = (p: string): Json | undefined => {
      const s = schemaOf(paths, p);
      const ref = isObject(s) ? s['$ref'] : undefined;
      return typeof ref === 'string' ? components.get(ref.replace('#/components/schemas/', '')) : undefined;
    };
    expect(target('/a')).toEqual(big);
    expect(target('/b')).toEqual(other);
  });

  it('keeps subtrees that differ only in format apart', () => {
    const withFormat = (format: string): JsonObject => ({
      type: 'object',
      // Many small members: the whole is large enough to share, no member is (so only the two variants are components).
      properties: { value: { type: 'string', format }, ...Object.fromEntries(Array.from({ length: 20 }, (_, i) => [`n${String(i)}`, { type: 'integer', minimum: i }])) },
    });
    const components = new Map<string, Json>();
    const paths = shareSchemas(
      { '/a': { get: opWith(withFormat('uuid')) }, '/b': { get: opWith(withFormat('email')) }, '/c': { get: opWith(withFormat('uuid')) }, '/d': { get: opWith(withFormat('email')) } },
      components,
    );
    expect(components.size).toBe(2);
    expect(schemaOf(paths, '/a')).not.toEqual(schemaOf(paths, '/b'));
    expect([...components.values()]).toEqual(expect.arrayContaining([withFormat('uuid'), withFormat('email')]));
  });

  // T-325: the name carried the property or keyword where the subtree was met FIRST, so reordering or removing an unrelated
  // operation renamed the component. Now: the given contract name, otherwise the content hash alone.
  it('names a shared subtree by the given contract name, independently of where it is met first', () => {
    const names = new Map([[canonicalKey(big), 'services.Big']]);
    const nested: JsonObject = { type: 'object', properties: { inner: big } };
    const first = new Map<string, Json>();
    shareSchemas({ '/a': { get: opWith(big) }, '/b': { get: opWith(nested) } }, first, names);
    const second = new Map<string, Json>();
    shareSchemas({ '/a': { get: opWith(nested) }, '/b': { get: opWith(big) } }, second, names);
    expect([...first.keys()]).toEqual(['services.Big']);
    expect([...second.keys()]).toEqual(['services.Big']);
  });

  it('a subtree without a contract name gets the same hash name wherever it is met first', () => {
    const nested: JsonObject = { type: 'object', properties: { inner: big } };
    const run = (order: 'big-first' | 'nested-first'): string[] => {
      const components = new Map<string, Json>();
      const a = order === 'big-first' ? big : nested;
      const b = order === 'big-first' ? nested : big;
      shareSchemas({ '/a': { get: opWith(a) }, '/b': { get: opWith(b) } }, components);
      return [...components.keys()];
    };
    expect(run('big-first')).toEqual(run('nested-first'));
  });

  it('refuses a shared name that is already a component', () => {
    const components = new Map<string, Json>([['services.Big', { type: 'string' }]]);
    const names = new Map([[canonicalKey(big), 'services.Big']]);
    expect(() => shareSchemas({ '/a': { get: opWith(big) }, '/b': { get: opWith(big) } }, components, names)).toThrow(/services\.Big collides/);
  });
});

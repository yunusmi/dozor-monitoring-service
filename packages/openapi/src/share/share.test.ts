import { describe, expect, it } from 'vitest';
import { type Json, type JsonObject } from '../json/index.ts';
import { MIN_SHARED_SIZE, shareSchemas } from './index.ts';

const big: JsonObject = { type: 'object', properties: { value: { type: 'string', description: 'x'.repeat(MIN_SHARED_SIZE) } } };
const opWith = (schema: JsonObject): JsonObject => ({
  operationId: 'o',
  responses: { '200': { description: 'ok', content: { 'application/json': { schema } } } },
});

describe('shareSchemas', () => {
  it('moves a large subtree that occurs twice to components and refers to it', () => {
    const components = new Map<string, Json>();
    const paths = shareSchemas({ '/a': { get: opWith(big) }, '/b': { get: opWith(big) } }, components);
    const names = [...components.keys()];
    expect(names).toHaveLength(1);
    expect(names[0]).toMatch(/^Shared\.response\.[0-9a-f]{12}$/);
    const ref = { $ref: `#/components/schemas/${names[0]}` };
    expect(JSON.stringify(paths)).toContain(JSON.stringify(ref));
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
});

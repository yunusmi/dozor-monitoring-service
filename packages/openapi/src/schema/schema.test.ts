import { describe, expect, it } from 'vitest';
import { z } from 'zod';
import type { Json } from '../json/index.ts';
import { hoistDefinitions, isEmptyObjectSchema, toSchema } from './index.ts';

describe('what z.toJSONSchema cannot express', () => {
  it('a request transform is documented by its INPUT type, without a fallback', () => {
    const body = z.object({ n: z.string().transform((s) => s.length) });
    const r = toSchema(body, 'input');
    expect(r.inputTypeFallback).toBe(false);
    expect(r.schema['properties']).toEqual({ n: { type: 'string' } });
  });

  it('a response transform falls back to the INPUT type and says so', () => {
    const out = z.object({ n: z.string().transform((s) => s.length) });
    const r = toSchema(out, 'output');
    expect(r.inputTypeFallback).toBe(true);
    expect(r.schema['properties']).toEqual({ n: { type: 'string' } });
  });

  it('a refinement is dropped, the declared bounds stay', () => {
    const s = z.string().min(2).max(5).refine((v) => v !== 'ab', 'not ab');
    const r = toSchema(s, 'input');
    expect(r.schema).toEqual({ type: 'string', minLength: 2, maxLength: 5 });
    expect(r.inputTypeFallback).toBe(false);
  });

  it('a brand changes nothing in the schema', () => {
    const r = toSchema(z.string().uuid().brand<'Id'>(), 'output');
    expect(r.schema['format']).toBe('uuid');
    expect(r.inputTypeFallback).toBe(false);
  });

  it('a construct without a JSON form becomes "any value" and is reported', () => {
    const r = toSchema(z.object({ when: z.date() }), 'input');
    expect(r.inputTypeFallback).toBe(true);
    expect(r.schema['properties']).toEqual({ when: {} });
  });

  it('the dialect marker is removed (OpenAPI 3.1 declares the dialect once)', () => {
    expect(toSchema(z.string(), 'input').schema['$schema']).toBeUndefined();
  });

  it('recognises an empty object (no parameters, no body)', () => {
    expect(isEmptyObjectSchema(toSchema(z.strictObject({}), 'input').schema)).toBe(true);
    expect(isEmptyObjectSchema(toSchema(z.object({ a: z.string() }), 'input').schema)).toBe(false);
    expect(isEmptyObjectSchema(toSchema(z.string(), 'input').schema)).toBe(false);
  });

  // T-325: a z.record body has no `properties`, so it was taken for the empty object and dropped from the document.
  it('a record, a catch-all or a loose object is not empty: it accepts keys', () => {
    expect(isEmptyObjectSchema(toSchema(z.record(z.string(), z.number()), 'input').schema)).toBe(false);
    expect(isEmptyObjectSchema(toSchema(z.object({}).catchall(z.string()), 'input').schema)).toBe(false);
    expect(isEmptyObjectSchema(toSchema(z.looseObject({}), 'input').schema)).toBe(false);
    expect(isEmptyObjectSchema({ type: 'object', patternProperties: { '^x': { type: 'string' } } })).toBe(false);
    expect(isEmptyObjectSchema({ type: 'object', anyOf: [{ required: ['a'] }] })).toBe(false);
    expect(isEmptyObjectSchema({ type: 'object', properties: {}, additionalProperties: true })).toBe(false);
  });

  it('the empty contract shapes stay empty (Empty, NoBody, a plain object without keys)', () => {
    expect(isEmptyObjectSchema(toSchema(z.strictObject({}).optional(), 'input').schema)).toBe(true);
    expect(isEmptyObjectSchema(toSchema(z.object({}), 'input').schema)).toBe(true);
    expect(isEmptyObjectSchema({ type: 'object', properties: {}, additionalProperties: false, description: 'nothing' })).toBe(true);
  });
});

describe('hoistDefinitions', () => {
  it('moves a recursive type to components and rewrites its references', () => {
    type Node = { name: string; children: Node[] };
    const node: z.ZodType<Node> = z.object({ name: z.string(), children: z.lazy(() => z.array(node)) });
    const { schema } = toSchema(node, 'output');
    const components = new Map<string, Json>();
    const out = hoistDefinitions(schema, 'op.body', components);
    expect(out).toEqual({ $ref: '#/components/schemas/op.body' });
    const body = JSON.stringify(components.get('op.body'));
    expect(body).toContain('"$ref":"#/components/schemas/op.body"');
    expect(body).not.toContain('$defs');
    expect(body).not.toContain('"$ref":"#"');
  });

  // T-325: a `#` inside a part cut out of a larger schema (one query parameter) means that larger schema, not the part; hoisting
  // the part under its own name would silently change the meaning, so such a caller refuses it.
  it('refuses a root reference when asked to (a part of a recursive schema)', () => {
    const components = new Map<string, Json>();
    const part = { type: 'array', items: { $ref: '#' } };
    expect(() => hoistDefinitions(part, 'op.query.a', components, { rootRef: 'refuse' })).toThrow(/op\.query\.a: a reference to the root/);
    expect(components.size).toBe(0);
    expect(hoistDefinitions(part, 'op.body', components)).toEqual({ $ref: '#/components/schemas/op.body' });
  });

  it('keeps a schema without definitions inline', () => {
    const components = new Map<string, Json>();
    expect(hoistDefinitions({ type: 'string' }, 'x', components)).toEqual({ type: 'string' });
    expect(components.size).toBe(0);
  });

  it('refuses a reference it does not understand', () => {
    expect(() => hoistDefinitions({ $ref: 'http://elsewhere/x' }, 'x', new Map())).toThrow(/unsupported/);
  });

  it('moves named definitions with a safe name', () => {
    const components = new Map<string, Json>();
    const out = hoistDefinitions({ $ref: '#/$defs/a b', $defs: { 'a b': { type: 'string' } } }, 'p', components);
    expect(out).toEqual({ $ref: '#/components/schemas/p.a_b' });
    expect(components.get('p.a_b')).toEqual({ type: 'string' });
  });
});

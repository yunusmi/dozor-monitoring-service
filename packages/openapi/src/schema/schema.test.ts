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

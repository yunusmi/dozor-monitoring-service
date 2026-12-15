import { describe, expect, it } from 'vitest';
import { z } from 'zod';
import { buildOpenApiDocument } from '../build/index.ts';
import { AREAS, CONTRACT_MODULES } from '../endpoints/index.ts';
import { type Json, type JsonObject, canonicalKey, isObject } from '../json/index.ts';
import { toSchema } from '../schema/index.ts';
import { contractNames } from './index.ts';

const out = (s: z.ZodType): string => canonicalKey(toSchema(s, 'output', { open: true }).schema);
const inp = (s: z.ZodType): string => canonicalKey(toSchema(s, 'input').schema);

describe('contractNames (T-325: stable names of shared schemas)', () => {
  it('names an export <module>.<Export>; the request form too when it is the same', () => {
    const Thing = z.object({ id: z.string(), size: z.number() });
    const names = contractNames([{ name: 'services', exports: { Thing } }]);
    expect(names.get(out(Thing))).toBe('services.Thing');
    expect(inp(Thing)).toBe(out(Thing));
    expect(names.size).toBe(1);
  });

  it('gives the request form its own name when it differs (a default makes a field optional on input)', () => {
    const Page = z.object({ limit: z.number().default(50) });
    const names = contractNames([{ name: 'common', exports: { Page } }]);
    expect(names.get(out(Page))).toBe('common.Page');
    expect(names.get(inp(Page))).toBe('common.Page.input');
  });

  it('for the same schema exported twice, common wins, then module and export name, whatever the order of the list', () => {
    const Id = z.string().uuid();
    const Alias = Id;
    const a = contractNames([
      { name: 'checks', exports: { Id } },
      { name: 'common', exports: { Id } },
      { name: 'agents', exports: { Alias } },
    ]);
    const b = contractNames([
      { name: 'agents', exports: { Alias } },
      { name: 'common', exports: { Id } },
      { name: 'checks', exports: { Id } },
    ]);
    expect(a.get(out(Id))).toBe('common.Id');
    expect(b.get(out(Id))).toBe('common.Id');
    expect(contractNames([{ name: 'checks', exports: { Id } }, { name: 'agents', exports: { Alias } }]).get(out(Id))).toBe('agents.Alias');
    expect(contractNames([{ name: 'agents', exports: { Zed: Id, Alias } }]).get(out(Id))).toBe('agents.Alias');
  });

  it('skips what is no zod schema, a recursive schema and one zod cannot write', () => {
    interface Node {
      next: Node[];
    }
    const Tree: z.ZodType<Node> = z.object({ next: z.lazy(() => z.array(Tree)) });
    const Holder = z.object({ a: Tree, b: Tree });
    const Transformed = z.object({ n: z.string().transform((s) => s.length) });
    const names = contractNames([{ name: 'x', exports: { Tree, Holder, Transformed, LIMIT: 5, fn: () => 1, endpoints: [] } }]);
    expect(names.size).toBe(0);
  });

  it('refuses a module name that cannot be part of a component name', () => {
    expect(() => contractNames([{ name: 'a b', exports: {} }])).toThrow(/not a component name/);
  });

  it('the modules are common and every area, in the order of the areas (a new area cannot be forgotten)', () => {
    expect(CONTRACT_MODULES.map((m) => m.name)).toEqual(['common', ...AREAS.map((a) => a.name)]);
  });
});

describe('the named shared schemas of the document', () => {
  const doc = buildOpenApiDocument({ audience: 'all' });
  const components = doc['components'];
  const schemas: JsonObject = isObject(components) && isObject(components['schemas']) ? { ...components['schemas'] } : {};

  it('each one is the JSON Schema of the export it is named after (output, or input for `.input`)', () => {
    const named = Object.entries(schemas).filter(([n]) => /^[a-z-]+\.[A-Z]\w*(\.input)?$/.test(n));
    expect(named.length).toBeGreaterThan(5);
    for (const [name, schema] of named) {
      const [module, exportName, input] = name.split('.');
      const value = CONTRACT_MODULES.find((m) => m.name === module)?.exports[exportName ?? ''];
      if (!(value instanceof z.ZodType)) throw new Error(`${name}: no such export`);
      const expected: Json = input === 'input' ? toSchema(value, 'input').schema : toSchema(value, 'output', { open: true }).schema;
      // The component may refer to other shared components; compare with those inlined.
      expect(canonicalKey(inlineRefs(schema, schemas)), name).toBe(canonicalKey(expected));
    }
  });
});

function inlineRefs(v: Json, schemas: JsonObject): Json {
  if (Array.isArray(v)) return v.map((x: Json) => inlineRefs(x, schemas));
  if (!isObject(v)) return v;
  const ref = v['$ref'];
  if (typeof ref === 'string' && ref.startsWith('#/components/schemas/')) {
    const target = schemas[ref.slice('#/components/schemas/'.length)];
    if (target === undefined) throw new Error(`dangling ${ref}`);
    return inlineRefs(target, schemas);
  }
  return Object.fromEntries(Object.entries(v).map(([k, c]) => [k, inlineRefs(c, schemas)]));
}

// Two ways to read the same schema:
//  - the SERVER-EMIT schema (everything else in this package) is closed: enums are closed lists, strings and arrays
//    are bounded, refinements hold. The server uses it to check what it sends and what it receives.
//  - the CLIENT-PARSE schema derived here is open: an enum value the client does not know is kept as a string, a
//    discriminated union keeps an unknown variant, no upper bound or refinement applies, extra keys are ignored.
//    A released mobile app uses it, so a newer server never fails a whole page because of one new value.
import { z } from 'zod';
import { nodeOf, rec } from './schema-walk.ts';

function isZod(value: unknown): value is z.ZodType {
  return nodeOf(value) !== null;
}

function unionOf(options: readonly z.ZodType[]): z.ZodType {
  const [a, b, ...rest] = options;
  if (a === undefined) return z.never();
  if (b === undefined) return a;
  return z.union([a, b, ...rest]);
}

export interface ClientOptions {
  /** Keep an unknown variant of a discriminated union as a loose object (default true). */
  readonly unknownVariants?: boolean;
}

function items(value: unknown, options: ClientOptions): z.ZodType[] {
  return (Array.isArray(value) ? value : []).filter(isZod).map((s) => toClient(s, options));
}

function knownValues(optionList: unknown, discriminator: string): Set<string> {
  const out = new Set<string>();
  for (const option of Array.isArray(optionList) ? optionList : []) {
    const field = rec(rec(nodeOf(option)?.def['shape'])?.[discriminator]);
    const values = rec(rec(rec(field?.['_zod'])?.['def']))?.['values'];
    for (const v of Array.isArray(values) ? values : []) if (typeof v === 'string') out.add(v);
  }
  return out;
}

/** Derives the client-parse schema. An unknown schema kind throws: silence here would hide a gap. */
export function toClient(schema: z.ZodType, options: ClientOptions = {}): z.ZodType {
  const node = nodeOf(schema);
  if (node === null) throw new TypeError('toClient: not a zod schema');
  const d = node.def;
  const inner = (key: string): z.ZodType => {
    const child = d[key];
    if (!isZod(child)) throw new TypeError(`toClient: ${node.type} has no ${key}`);
    return toClient(child, options);
  };
  switch (node.type) {
    case 'object': {
      const shape: Record<string, z.ZodType> = {};
      for (const [name, child] of Object.entries(rec(d['shape']) ?? {})) {
        if (isZod(child)) shape[name] = toClient(child, options);
      }
      return z.object(shape);
    }
    case 'string':
    case 'template_literal':
      return z.string();
    case 'number':
      return z.number();
    case 'boolean':
      return z.boolean();
    case 'enum':
      return z.string();
    case 'literal':
      return schema;
    case 'null':
      return z.null();
    case 'undefined':
      return z.undefined();
    case 'unknown':
    case 'any':
    case 'lazy':
      return z.unknown();
    case 'array':
      return z.array(inner('element'));
    case 'tuple':
      return z.array(unionOf(items(d['items'], options)));
    case 'record':
      return z.record(z.string(), inner('valueType'));
    case 'union': {
      const variants = items(d['options'], options);
      const discriminator = d['discriminator'];
      // An unknown variant of a discriminated union is kept (its discriminator is read, the rest is passed through).
      if (typeof discriminator === 'string' && options.unknownVariants !== false) {
        // Only a value no known variant has: a known variant with a broken payload must still fail.
        const known = knownValues(d['options'], discriminator);
        variants.push(z.looseObject({ [discriminator]: z.string().check(z.refine((v) => !known.has(v))) }));
      }
      return unionOf(variants);
    }
    case 'optional':
      return inner('innerType').optional();
    case 'nullable':
      return inner('innerType').nullable();
    case 'default':
    case 'prefault':
    case 'nonoptional':
    case 'readonly':
    case 'catch':
      return inner('innerType');
    case 'pipe':
      return inner('in');
    default:
      throw new TypeError(`toClient: unsupported schema kind ${node.type}`);
  }
}

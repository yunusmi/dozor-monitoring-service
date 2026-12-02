// Two ways to read the same schema:
//  - the SERVER-EMIT schema (everything else in this package) is closed: enums are closed lists, strings and arrays
//    are bounded, refinements hold. The server uses it to check what it sends and what it receives.
//  - the CLIENT-PARSE schema derived here is open: an enum value the client does not know is kept as a string, a
//    discriminated union keeps an unknown variant, no upper bound or refinement applies, extra keys are ignored.
//    A released mobile app uses it, so a newer server never fails a whole page because of one new value.
import { z } from 'zod';
import { isPlainObject } from './primitives.ts';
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

type IsUnion<T, U = T> = T extends unknown ? ([U] extends [T] ? false : true) : never;
type OpenString<T extends string> = [IsUnion<T>] extends [true] ? string : T;
/** What a client reads where a newer server may send an object variant it does not know. */
export type UnknownVariant = { readonly [key: string]: unknown };
type OpenMap<T, L extends boolean> = { [K in keyof T]: Open<T[K], L> };
type OpenMixed<T, L extends boolean> = T extends string
  ? string
  : T extends number | boolean | null | undefined
    ? T
    : T extends readonly (infer U)[]
      ? Open<U, L>[]
      : T extends object
        ? OpenMap<T, L>
        : T;
/**
 * The type of a value parsed by the open (client) schema: an enum (a union of two or more string literals) is a
 * string; a single literal stays (it is a discriminator); numbers, booleans and null are unchanged; objects and
 * arrays are opened recursively. With `L = true` a union of objects also admits an UnknownVariant.
 */
export type Open<T, L extends boolean = false> = [T] extends [string]
  ? OpenString<T>
  : [T] extends [number | boolean | null | undefined]
    ? T
    : [T] extends [readonly (infer U)[]]
      ? Open<U, L>[]
      : [T] extends [object]
        ? L extends true
          ? [IsUnion<T>] extends [true]
            ? OpenMap<T, L> | UnknownVariant
            : OpenMap<T, L>
          : OpenMap<T, L>
        : OpenMixed<T, L>;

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
export function toClient<S extends z.ZodType>(schema: S, options: { readonly unknownVariants: false }): z.ZodType<Open<z.output<S>>>;
export function toClient<S extends z.ZodType>(schema: S, options?: ClientOptions): z.ZodType<Open<z.output<S>, true>>;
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
    case 'unknown': {
      // The only checked `unknown` of this package is JsonPayload (a bounded JSON object). The client does not repeat the
      // bounds, but it does not claim an object for a value that is not one: a plain object is required.
      const checked = Array.isArray(d['checks']) && d['checks'].length > 0;
      return checked ? z.unknown().refine(isPlainObject, { message: 'expected an object' }) : z.unknown();
    }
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

/**
 * A type guard for the KNOWN variants of a schema: `isKnown(Check)(item)` narrows an item read in the default (open)
 * mode, where an unknown variant is kept as an `UnknownVariant`, to the variants this client was built with; after it a
 * discriminated union can be narrowed by its `kind` without a cast. Additive: nothing else changes.
 */
export function isKnown<S extends z.ZodType>(schema: S): (value: unknown) => value is Open<z.output<S>> {
  const closed = toClient(schema, { unknownVariants: false });
  return (value: unknown): value is Open<z.output<S>> => closed.safeParse(value).success;
}

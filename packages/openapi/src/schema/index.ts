// zod -> JSON Schema (draft 2020-12, the dialect of OpenAPI 3.1) with z.toJSONSchema. Nothing here is written by hand.
//
// What z.toJSONSchema cannot express, and what we do about it:
//  - refinements (`.refine`, `z.refine` checks, `.superRefine`) are dropped: the document shows the type and the declared
//    bounds, not the custom predicate. The server still enforces it.
//  - transforms / pipes: a request uses the INPUT side (what a client sends), which zod can always express. A response is
//    first tried as OUTPUT; when zod cannot express it (a transform), the INPUT type is used and the part is reported in
//    `inputTypeFallback` (the operation carries `x-dozor-input-type-fallback`).
//  - brands only change the TypeScript type, not the JSON Schema.
//  - a construct with no JSON form at all (z.custom, z.date, a bigint, a function) becomes `{}` (any value) and is reported in
//    the same way.
import { z } from 'zod';
import { type Json, type JsonObject, isList, isObject, toJson } from '../json/index.ts';
import { mapChildren } from '../share/index.ts';

export interface SchemaResult {
  readonly schema: JsonObject;
  /** True when the strict conversion failed and the lenient INPUT conversion was used. */
  readonly inputTypeFallback: boolean;
}

/**
 * Removes `additionalProperties: false` at every schema position. zod closes every object when it writes the OUTPUT side, but a
 * response may gain properties (the API changes additively), so a client must not reject an unknown one.
 */
export function openObjects(s: JsonObject): JsonObject {
  const open = (node: JsonObject): Json => {
    const copy: JsonObject = { ...node };
    if (copy['additionalProperties'] === false) delete copy['additionalProperties'];
    return mapChildren(copy, open);
  };
  const out = open(s);
  if (!isObject(out)) throw new Error('unreachable');
  return { ...out };
}

/** `open`: a response schema (see openObjects). Request schemas stay closed: the server rejects an unknown key. */
export function toSchema(schema: z.ZodType, io: 'input' | 'output', options: { readonly open?: boolean } = {}): SchemaResult {
  let raw: unknown;
  let inputTypeFallback = false;
  try {
    raw = z.toJSONSchema(schema, { io, unrepresentable: 'throw', target: 'draft-2020-12' });
  } catch {
    raw = z.toJSONSchema(schema, { io: 'input', unrepresentable: 'any', target: 'draft-2020-12' });
    inputTypeFallback = true;
  }
  const json = toJson(raw);
  if (!isObject(json)) throw new Error('a JSON Schema must be an object');
  const rest: JsonObject = { ...json };
  delete rest['$schema'];
  return { schema: options.open === true ? openObjects(rest) : rest, inputTypeFallback };
}

// Keywords that do not let an object schema accept a key. Anything else (additionalProperties other than false, propertyNames,
// patternProperties, a combinator, $defs, ...) may, so the schema is not empty.
const EMPTY_OBJECT_KEYS = new Set(['type', 'properties', 'additionalProperties', 'description', 'title']);

/**
 * A schema without a single key to send (the contracts' `Empty`, `NoBody`, `z.object({})`): no parameters, no body.
 * A record (`additionalProperties: <schema>`), a catch-all or a loose object accepts keys and is NOT empty.
 */
export function isEmptyObjectSchema(s: JsonObject): boolean {
  const props = s['properties'];
  const extra = s['additionalProperties'];
  return (
    s['type'] === 'object' &&
    Object.keys(s).every((k) => EMPTY_OBJECT_KEYS.has(k)) &&
    (props === undefined || (isObject(props) && Object.keys(props).length === 0)) &&
    (extra === undefined || extra === false)
  );
}

const REF = /^#\/\$defs\/(.+)$/;

/**
 * JSON Schema `$defs` and `#` point into the schema they sit in; in OpenAPI they would point into the whole document.
 * The definitions (recursive and reused types) are moved to `components.schemas` under `<prefix>.<name>`, and every `$ref` is rewritten.
 *
 * `rootRef: 'refuse'` is for a PART of a larger schema (one query parameter): there `#` means the larger schema, which the part
 * cannot point to, so it is an error instead of a reference to the part itself.
 */
export function hoistDefinitions(
  schema: JsonObject,
  prefix: string,
  components: Map<string, Json>,
  options: { readonly rootRef?: 'hoist' | 'refuse' } = {},
): JsonObject {
  const defs = schema['$defs'];
  const name = (n: string): string => `${prefix}.${n.replace(/[^A-Za-z0-9._-]/g, '_')}`;
  let usesRoot = false;
  const rewrite = (v: Json): Json => {
    if (isList(v)) return v.map(rewrite);
    if (!isObject(v)) return v;
    const out: JsonObject = {};
    for (const [k, child] of Object.entries(v)) {
      if (k === '$ref' && typeof child === 'string') {
        if (child === '#') {
          if (options.rootRef === 'refuse') throw new Error(`${prefix}: a reference to the root schema (a recursive type) cannot be expressed here`);
          usesRoot = true;
          out[k] = `#/components/schemas/${prefix}`;
        } else {
          const m = REF.exec(child);
          if (m?.[1] === undefined) throw new Error(`${prefix}: unsupported $ref ${child}`);
          out[k] = `#/components/schemas/${name(decodeURIComponent(m[1]))}`;
        }
      } else {
        out[k] = rewrite(child);
      }
    }
    return out;
  };
  const body: JsonObject = { ...schema };
  delete body['$defs'];
  const rewritten = rewrite(body);
  if (!isObject(rewritten)) throw new Error('unreachable: a rewritten schema is an object');
  if (isObject(defs)) {
    for (const [n, d] of Object.entries(defs)) add(components, name(n), rewrite(d));
  }
  if (usesRoot) {
    add(components, prefix, rewritten);
    return { $ref: `#/components/schemas/${prefix}` };
  }
  return { ...rewritten };
}

export function add(components: Map<string, Json>, key: string, value: Json): void {
  if (components.has(key)) throw new Error(`component ${key} is defined twice`);
  components.set(key, value);
}

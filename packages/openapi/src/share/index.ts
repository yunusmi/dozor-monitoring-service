// z.toJSONSchema inlines every reused schema (an id, an enum, the check configuration), so the same large subtree appears under
// many operations. This pass moves each large subtree that occurs more than once to `components.schemas` and replaces it with a
// `$ref`. It is mechanical (the same input gives the same document) and changes no meaning. Two subtrees are the same when their
// JSON is equal up to the order of object keys; a description or a format is part of the meaning and keeps them apart.
import { type Json, type JsonObject, canonicalKey, isList, isObject, shortHashLong, text } from '../json/index.ts';

/** Smaller subtrees stay inline: a `$ref` would not pay off. */
export const MIN_SHARED_SIZE = 300;

/** The name of a shared subtree that is not a named contract export: `Shared.` and the first 12 hex digits of its content hash. */
export const SHARED_PREFIX = 'Shared.';

// Keywords whose value is a schema, a list of schemas, or a map of schemas. Everything else (enum, const, default, examples, ...) is data.
const SCHEMA_KEYS = new Set(['items', 'additionalProperties', 'not', 'if', 'then', 'else', 'propertyNames', 'contains', 'unevaluatedItems', 'unevaluatedProperties']);
const SCHEMA_LIST_KEYS = new Set(['anyOf', 'oneOf', 'allOf', 'prefixItems']);
const SCHEMA_MAP_KEYS = new Set(['properties', 'patternProperties', '$defs', 'dependentSchemas']);

/** Calls `fn` for every schema node of a schema, the node itself first, then its children. */
export function mapChildren(s: JsonObject, fn: (child: JsonObject, hint: string) => Json): JsonObject {
  const out: JsonObject = {};
  for (const [k, v] of Object.entries(s)) {
    if (SCHEMA_KEYS.has(k) && isObject(v)) {
      out[k] = fn(v, k === 'items' ? 'item' : k);
    } else if (SCHEMA_LIST_KEYS.has(k) && isList(v)) {
      out[k] = v.map((x) => (isObject(x) ? fn(x, k) : x));
    } else if (SCHEMA_MAP_KEYS.has(k) && isObject(v)) {
      const m: JsonObject = {};
      for (const [name, child] of Object.entries(v)) m[name] = isObject(child) ? fn(child, name) : child;
      out[k] = m;
    } else {
      out[k] = v;
    }
  }
  return out;
}

function sizeOf(s: JsonObject): number {
  return JSON.stringify(s).length;
}

/** The schema roots of an operation: parameters, request body, responses. */
function mapOperation(op: JsonObject, fn: (schema: JsonObject, hint: string) => Json): JsonObject {
  const out: JsonObject = { ...op };
  const params = op['parameters'];
  if (isList(params)) {
    out['parameters'] = params.map((p) => (isObject(p) && isObject(p['schema']) ? { ...p, schema: fn(p['schema'], text(p['name'], 'a parameter name')) } : p));
  }
  const mapContent = (holder: Json | undefined, hint: string): Json | undefined => {
    if (!isObject(holder) || !isObject(holder['content'])) return holder;
    const content: JsonObject = {};
    for (const [type, media] of Object.entries(holder['content'])) {
      content[type] = isObject(media) && isObject(media['schema']) ? { ...media, schema: fn(media['schema'], hint) } : media;
    }
    return { ...holder, content };
  };
  const body = mapContent(op['requestBody'], 'body');
  if (body !== undefined) out['requestBody'] = body;
  const responses = op['responses'];
  if (isObject(responses)) {
    const r: JsonObject = {};
    for (const [status, resp] of Object.entries(responses)) r[status] = mapContent(resp, 'response') ?? resp;
    out['responses'] = r;
  }
  return out;
}

/**
 * `names` maps the canonical key (`canonicalKey`) of a schema to the name of the contract export it is (see ../names). A shared
 * subtree found there is called by that name; any other is `Shared.<content hash>`. Neither depends on where the subtree occurs or
 * on the order of the operations, so a change elsewhere in the contracts does not rename it.
 */
export function shareSchemas(
  paths: Readonly<Record<string, JsonObject>>,
  components: Map<string, Json>,
  names: ReadonlyMap<string, string> = new Map(),
): Record<string, JsonObject> {
  const before = [...components.entries()];
  // Pass 1: how often does each large subtree occur? The key ignores the key order: the same schema is the same subtree.
  const counts = new Map<string, number>();
  const count = (s: JsonObject, hint: string): Json => {
    void hint;
    if (s['$ref'] === undefined && sizeOf(s) >= MIN_SHARED_SIZE) {
      const key = canonicalKey(s);
      const seen = counts.get(key) ?? 0;
      counts.set(key, seen + 1);
      // A repeat is not walked again: what sits inside it is counted once, so a part that only ever occurs inside a shared
      // subtree stays inside it.
      if (seen > 0) return s;
    }
    mapChildren(s, count);
    return s;
  };
  const eachOperation = (fn: (op: JsonObject) => void): void => {
    for (const item of Object.values(paths)) for (const [k, v] of Object.entries(item)) if (k !== 'servers' && isObject(v)) fn(v);
  };
  eachOperation((op) => mapOperation(op, count));
  for (const c of components.values()) if (isObject(c)) count(c, 'schema');

  // Pass 2: replace the repeated ones, outermost first; the body of a shared schema is processed too.
  const shared = new Map<string, string>();
  const rewrite = (s: JsonObject, hint: string): Json => {
    void hint;
    const key = canonicalKey(s);
    if (s['$ref'] === undefined && (counts.get(key) ?? 0) > 1) {
      const known = shared.get(key);
      if (known !== undefined) return { $ref: `#/components/schemas/${known}` };
      const name = names.get(key) ?? `${SHARED_PREFIX}${shortHashLong(s)}`;
      if (components.has(name)) throw new Error(`shared schema name ${name} collides`);
      shared.set(key, name);
      components.set(name, mapChildren(s, rewrite));
      return { $ref: `#/components/schemas/${name}` };
    }
    return mapChildren(s, rewrite);
  };
  const out: Record<string, JsonObject> = {};
  for (const [p, item] of Object.entries(paths)) {
    const next: JsonObject = {};
    for (const [k, v] of Object.entries(item)) next[k] = k !== 'servers' && isObject(v) ? mapOperation(v, rewrite) : v;
    out[p] = next;
  }
  // The components that existed before this pass (hoisted definitions) get their repeats replaced too; the shared ones are done.
  for (const [name, c] of before) {
    if (isObject(c)) components.set(name, mapChildren(c, rewrite));
  }
  return out;
}

// What a route reads of a request body, derived from its descriptor (T-211): no hand list of routes.
//   - a descriptor whose body schema is empty (`NoBody`: nothing or `{}`; any empty object, `z.undefined()`, under optional, nullable
//     or default wrappers) takes no body: at most NO_BODY_MAX_BYTES are read, a declared or streamed body above that is refused before
//     it is buffered (413, connection closed), never the 1 MiB of a JSON body; what fits is JSON for the contract (`{}` passes);
//   - such a route called only with a secret in the path (heartbeat) drops a small body that is not declared JSON, so what a cron job
//     sends with `curl -d` (form-urlencoded) or with no content type works; a JSON body is still checked by the contract;
//   - every other route reads JSON with DEFAULT_BODY_LIMITS (json-body.ts).
// A schema this walk does not know (a union, a custom type) counts as a body: the 1 MiB limit applies, as before T-211.
import type { Endpoint } from '@dozor/contracts/common';
import { type BodyLimits, DEFAULT_BODY_LIMITS } from './json-body.ts';

/** Bytes a route without a body still reads: `{}` with some whitespace. Above this the request is refused (413). */
export const NO_BODY_MAX_BYTES = 64;

export type BodyPolicy =
  | { readonly kind: 'json'; readonly limits: BodyLimits }
  /** `dropsNonJson`: a body not declared JSON (form-urlencoded, text, no type) is read and dropped; a JSON one must fit the contract. */
  | { readonly kind: 'none'; readonly maxBytes: number; readonly dropsNonJson: boolean };

type Rec = Readonly<Record<string, unknown>>;

function rec(value: unknown): Rec | null {
  return typeof value === 'object' && value !== null ? (value as Rec) : null;
}

/** The definition of a zod 4 schema (`_zod.def`), or null for anything else. */
function defOf(schema: unknown): Rec | null {
  const def = rec(rec(rec(schema)?.['_zod'])?.['def']);
  return def !== null && typeof def['type'] === 'string' ? def : null;
}

const WRAPPERS = new Set(['optional', 'nullable', 'default', 'prefault', 'readonly']);
/** Wrappers peeled at most (a schema is a finite tree; this only bounds a malformed one). */
const MAX_WRAPPERS = 16;

/** True when the body schema accepts no content: an empty object without a catchall, or `undefined`, under any wrappers. */
export function isEmptyBody(schema: unknown): boolean {
  let def = defOf(schema);
  for (let peeled = 0; def !== null && WRAPPERS.has(String(def['type'])) && peeled < MAX_WRAPPERS; peeled += 1) {
    def = defOf(def['innerType']);
  }
  if (def === null) return false;
  if (def['type'] === 'undefined') return true;
  if (def['type'] !== 'object') return false;
  const shape = rec(def['shape']);
  if (shape === null || Object.keys(shape).length > 0) return false;
  // A catchall of `never` (strictObject) accepts no key; any other catchall (looseObject, `.catchall(x)`) takes a body.
  const catchall = defOf(def['catchall']);
  return def['catchall'] === undefined || catchall?.['type'] === 'never';
}

/** Called with a secret in the path only (a heartbeat URL of a cron job). */
function pathTokenOnly(endpoint: Pick<Endpoint, 'auth'>): boolean {
  return endpoint.auth.length > 0 && endpoint.auth.every((method) => method.kind === 'path_token');
}

export function bodyPolicyOf(endpoint: Pick<Endpoint, 'auth' | 'body'>): BodyPolicy {
  if (!isEmptyBody(endpoint.body)) return { kind: 'json', limits: DEFAULT_BODY_LIMITS };
  return { kind: 'none', maxBytes: NO_BODY_MAX_BYTES, dropsNonJson: pathTokenOnly(endpoint) };
}

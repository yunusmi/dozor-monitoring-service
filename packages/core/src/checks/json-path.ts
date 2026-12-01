// A small safe JSONPath subset: `$`, `.name`, `[0]`, `['name']`; the prototype spelling `body.status` is also accepted.
export type PathSegment = string | number;

const FORBIDDEN_KEYS: ReadonlySet<string> = new Set(['__proto__', 'constructor', 'prototype']);
const MAX_SEGMENTS = 32;
const MAX_PATH_LENGTH = 256;
const NAME = /^[A-Za-z_][A-Za-z0-9_-]*/;
const INDEX = /^\[(\d{1,9})\]/;
const QUOTED = /^\[(?:'([^'\\]*)'|"([^"\\]*)")\]/;

export function parseJsonPath(path: string): readonly PathSegment[] | null {
  if (path.length === 0 || path.length > MAX_PATH_LENGTH) return null;
  let rest: string;
  if (path.startsWith('$')) rest = path.slice(1);
  else if (path === 'body' || path.startsWith('body.') || path.startsWith('body[')) rest = path.slice(4);
  else return null;

  const segments: PathSegment[] = [];
  while (rest.length > 0) {
    if (segments.length >= MAX_SEGMENTS) return null;
    let key: PathSegment;
    if (rest.startsWith('.')) {
      const m = NAME.exec(rest.slice(1));
      if (m === null) return null;
      key = m[0];
      rest = rest.slice(1 + m[0].length);
    } else if (rest.startsWith('[')) {
      const idx = INDEX.exec(rest);
      const quoted = QUOTED.exec(rest);
      if (idx !== null && idx[1] !== undefined) {
        key = Number(idx[1]);
        rest = rest.slice(idx[0].length);
      } else if (quoted !== null) {
        key = quoted[1] ?? quoted[2] ?? '';
        rest = rest.slice(quoted[0].length);
      } else return null;
    } else return null;
    if (typeof key === 'string' && FORBIDDEN_KEYS.has(key)) return null;
    segments.push(key);
  }
  return segments;
}

export type JsonLookup = { readonly found: true; readonly value: unknown } | { readonly found: false };

// Reads only own properties and array elements, never the prototype chain.
export function lookupJsonPath(root: unknown, segments: readonly PathSegment[]): JsonLookup {
  let current: unknown = root;
  for (const seg of segments) {
    if (typeof seg === 'number') {
      if (!Array.isArray(current) || seg >= current.length) return { found: false };
      current = current[seg];
    } else {
      if (typeof current !== 'object' || current === null || Array.isArray(current)) return { found: false };
      if (FORBIDDEN_KEYS.has(seg) || !Object.hasOwn(current, seg)) return { found: false };
      current = (current as Readonly<Record<string, unknown>>)[seg];
    }
  }
  return { found: true, value: current };
}

// null: the path itself is invalid
export function evaluateJsonPath(root: unknown, path: string): JsonLookup | null {
  const segments = parseJsonPath(path);
  return segments === null ? null : lookupJsonPath(root, segments);
}

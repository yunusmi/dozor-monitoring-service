// A small safe JSONPath subset: `$`, `.name`, `[0]`, `['name']`; the prototype spelling `body.status` is also accepted.
// No recursion over the document, no eval: the cost is bounded by the path length.
export type PathSegment = string | number;

const MAX_SEGMENTS = 32;
export const MAX_JSON_PATH_LENGTH = 256;
const NAME = /^[A-Za-z_][A-Za-z0-9_-]*/;
const INDEX = /^\[(0|[1-9]\d{0,8})\]/; // no leading zeros: [01] is ambiguous
const QUOTED = /^\[(?:'([^'\\]*)'|"([^"\\]*)")\]/;

export function parseJsonPath(path: string): readonly PathSegment[] | null {
  if (path.length === 0 || path.length > MAX_JSON_PATH_LENGTH) return null;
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
    segments.push(key);
  }
  return segments;
}

export type JsonLookup = { readonly found: true; readonly value: unknown } | { readonly found: false };

// Reads only own data properties and array elements, never the prototype chain or accessors: `$.constructor` on
// an ordinary object is "not found", while a JSON body that really has a "constructor" key is readable.
export function lookupJsonPath(root: unknown, segments: readonly PathSegment[]): JsonLookup {
  let current: unknown = root;
  for (const seg of segments) {
    if (typeof seg === 'number') {
      if (!Array.isArray(current) || seg >= current.length) return { found: false };
      current = current[seg];
    } else {
      if (typeof current !== 'object' || current === null || Array.isArray(current)) return { found: false };
      const descriptor = Object.getOwnPropertyDescriptor(current, seg);
      if (descriptor === undefined || !('value' in descriptor)) return { found: false };
      current = descriptor.value;
    }
  }
  return { found: true, value: current };
}

// null: the path itself is invalid
export function evaluateJsonPath(root: unknown, path: string): JsonLookup | null {
  const segments = parseJsonPath(path);
  return segments === null ? null : lookupJsonPath(root, segments);
}

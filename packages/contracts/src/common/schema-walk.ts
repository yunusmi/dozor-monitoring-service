// Test support: walks the internals of zod schemas to check structural rules (strictness, bounds, secrets).
// It reads `_zod.def` through type guards, so there is no cast.

export type Rec = Readonly<Record<string, unknown>>;

export function rec(value: unknown): Rec | null {
  return typeof value === 'object' && value !== null ? (value as Rec) : null;
}

export interface Node {
  readonly type: string;
  readonly def: Rec;
  readonly bag: Rec;
}

export function nodeOf(schema: unknown): Node | null {
  const inner = rec(rec(schema)?.['_zod']);
  const def = rec(inner?.['def']);
  if (def === null || typeof def['type'] !== 'string') return null;
  return { type: def['type'], def, bag: rec(inner?.['bag']) ?? {} };
}

function asList(value: unknown): unknown[] {
  return Array.isArray(value) ? (value as unknown[]) : [];
}

/** Child schemas with the name of the property they sit under (objects) or '' otherwise. */
export function children(node: Node): { readonly name: string; readonly schema: unknown }[] {
  const d = node.def;
  switch (node.type) {
    case 'object': {
      const shape = rec(d['shape']) ?? {};
      const out = Object.entries(shape).map(([name, schema]) => ({ name, schema }));
      if (d['catchall'] !== undefined && d['catchall'] !== null) out.push({ name: '', schema: d['catchall'] });
      return out;
    }
    case 'array':
      return [{ name: '', schema: d['element'] }];
    case 'union':
      return asList(d['options']).map((schema) => ({ name: '', schema }));
    case 'intersection':
      return [{ name: '', schema: d['left'] }, { name: '', schema: d['right'] }];
    case 'record':
      return [{ name: '', schema: d['keyType'] }, { name: '', schema: d['valueType'] }];
    case 'tuple': {
      const out = asList(d['items']).map((schema) => ({ name: '', schema }));
      // a variadic tail (`z.tuple([a], rest)`) is a schema too
      if (d['rest'] !== undefined && d['rest'] !== null) out.push({ name: '', schema: d['rest'] });
      return out;
    }
    case 'lazy': {
      // z.lazy(): the schema it resolves to is walked (the walk of a recursive schema stops at the first revisit)
      const getter = d['getter'];
      return typeof getter === 'function' ? [{ name: '', schema: Reflect.apply(getter, undefined, []) as unknown }] : [];
    }
    case 'pipe':
      return [{ name: '', schema: d['in'] }, { name: '', schema: d['out'] }];
    case 'optional':
    case 'nullable':
    case 'default':
    case 'prefault':
    case 'nonoptional':
    case 'readonly':
    case 'catch':
      return [{ name: '', schema: d['innerType'] }];
    case 'string':
    case 'number':
    case 'boolean':
    case 'enum':
    case 'literal':
    case 'null':
    case 'undefined':
    case 'unknown':
    case 'any':
    case 'never':
    case 'transform':
    case 'template_literal':
      return [];
    default:
      // An unknown node type must not pass silently: a walker that skips it would miss a secret or a bound.
      throw new TypeError(`schema-walk: unknown node type ${node.type}`);
  }
}

/** Depth-first visit of every node; `path` is a dotted description for messages. */
export function walk(
  schema: unknown,
  visit: (node: Node, path: string, propertyName: string) => void,
  path = '$',
  name = '',
  seen: Set<unknown> = new Set(),
): void {
  if (schema === undefined || schema === null) return;
  const node = nodeOf(schema);
  // Something that is not a schema must not be skipped silently: it could hide a secret or a missing bound.
  if (node === null) throw new TypeError(`schema-walk: not a schema at ${path}`);
  if (seen.has(node.def)) return;
  seen.add(node.def);
  visit(node, path, name);
  for (const child of children(node)) {
    walk(child.schema, visit, child.name === '' ? `${path}[]` : `${path}.${child.name}`, child.name, seen);
  }
  // the same schema object may legitimately sit in two places: only a cycle must stop the walk
  seen.delete(node.def);
}

export function isStrictObject(node: Node): boolean {
  const catchall = nodeOf(node.def['catchall']);
  return catchall?.type === 'never';
}

/** Property names of an object node whose schema is, after unwrapping optional/nullable, `{secret: ...}` only. */
export function unwrap(schema: unknown): Node | null {
  let node = nodeOf(schema);
  while (node !== null && ['optional', 'nullable', 'default', 'readonly'].includes(node.type)) {
    node = nodeOf(node.def['innerType']);
  }
  return node;
}

export interface Bounds {
  readonly maxLength: number | undefined;
  readonly min: number | undefined;
  readonly max: number | undefined;
}

/** Explicit bounds declared by `.max()`, `.length()`, `.min()` ... on a node (they live in `def.checks`). */
export function boundsOf(node: Node): Bounds {
  let maxLength: number | undefined;
  let min: number | undefined;
  let max: number | undefined;
  const checks = node.def['checks'];
  for (const check of Array.isArray(checks) ? checks : []) {
    const d = rec(rec(rec(check)?.['_zod'])?.['def']);
    if (d === null) continue;
    const kind = d['check'];
    if (kind === 'max_length' && typeof d['maximum'] === 'number') maxLength = d['maximum'];
    if (kind === 'length_equals' && typeof d['length'] === 'number') maxLength = d['length'];
    if (kind === 'greater_than' && typeof d['value'] === 'number') min = d['value'];
    if (kind === 'less_than' && typeof d['value'] === 'number') max = d['value'];
  }
  return { maxLength, min, max };
}

/** True when a string node carries a regex check whose source is `pattern`. */
function hasPattern(node: Node, pattern: RegExp): boolean {
  const checks = node.def['checks'];
  for (const check of Array.isArray(checks) ? checks : []) {
    const d = rec(rec(rec(check)?.['_zod'])?.['def']);
    const p = d?.['pattern'];
    if (d?.['check'] === 'string_format' && d['format'] === 'regex' && p instanceof RegExp && p.source === pattern.source) return true;
  }
  return false;
}

/**
 * Whether an object node is a secret REFERENCE: `{secret: name}` or `{k, secret, prefix?}` where `secret` is a string
 * that must match the secret-name pattern and is at most 100 long. An object with a plain `secret: string` is not a
 * reference: that field could hold the value itself.
 */
export function isSecretReference(node: Node, secretNamePattern: RegExp): boolean {
  if (node.type !== 'object') return false;
  const shape = rec(node.def['shape']) ?? {};
  const keys = Object.keys(shape).sort().join(',');
  if (keys !== 'secret' && keys !== 'k,secret' && keys !== 'k,prefix,secret') return false;
  const field = unwrap(shape['secret']);
  if (field === null || field.type !== 'string') return false;
  const max = boundsOf(field).maxLength;
  return max !== undefined && max <= 100 && hasPattern(field, secretNamePattern);
}

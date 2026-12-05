// One reviewable line per operation (and per shared part), like the endpoint table of the contracts: a contract change that alters
// the document changes a line, so it shows in review. The expected lines live in ../fingerprints and are compared by a test.
import { type Json, type JsonObject, isList, isObject, shortHash, text } from '../json/index.ts';

const SHARED = /^#\/components\/(responses|parameters)\//;
const SCHEMA_REF = /^#\/components\/schemas\/(.+)$/;

function refsOf(v: Json, out: Set<string>): void {
  if (isList(v)) {
    for (const x of v) refsOf(x, out);
  } else if (isObject(v)) {
    for (const [k, child] of Object.entries(v)) {
      if (k === '$ref' && typeof child === 'string') out.add(child);
      else refsOf(child, out);
    }
  }
}

/** The operation plus the schemas it reaches (hoisted definitions), without the shared error responses and header. */
function closure(op: Json, schemas: JsonObject): Json {
  const found = new Map<string, Json>();
  const todo: Json[] = [op];
  while (todo.length > 0) {
    const next = todo.pop();
    if (next === undefined) break;
    const refs = new Set<string>();
    refsOf(next, refs);
    for (const ref of [...refs].sort()) {
      const m = SCHEMA_REF.exec(ref);
      const name = m?.[1];
      if (name === undefined || SHARED.test(ref) || found.has(name) || name === 'ErrorResponse') continue;
      const target = schemas[name];
      if (target === undefined) throw new Error(`dangling reference ${ref}`);
      found.set(name, target);
      todo.push(target);
    }
  }
  return { op, schemas: Object.fromEntries([...found.entries()].sort(([a], [b]) => (a < b ? -1 : 1))) };
}

function members(v: Json | undefined, what: string): JsonObject {
  if (!isObject(v)) throw new Error(`the document has no ${what}`);
  return v;
}

export function fingerprintLines(doc: JsonObject): string[] {
  const paths = members(doc['paths'], 'paths');
  const components = members(doc['components'], 'components');
  const schemas = members(components['schemas'], 'components.schemas');
  const lines: string[] = [];
  for (const [path, item] of Object.entries(paths)) {
    for (const [method, op] of Object.entries(members(item, path))) {
      if (method === 'servers') continue;
      const o = members(op, `${method} ${path}`);
      const scopes = isList(o['x-dozor-scopes']) ? o['x-dozor-scopes'].map((x) => text(x, 'a scope')).join('|') : '-';
      lines.push(`${text(o['operationId'], 'operationId')} ${method.toUpperCase()} ${path} scopes=${scopes} ${shortHash(closure(o, schemas))}`);
    }
  }
  lines.sort();
  lines.push(`shared ErrorResponse ${shortHash(schemas['ErrorResponse'] ?? null)}`);
  lines.push(`shared responses ${shortHash(components['responses'] ?? null)}`);
  lines.push(`shared parameters ${shortHash(components['parameters'] ?? null)}`);
  lines.push(`shared securitySchemes ${shortHash(components['securitySchemes'] ?? null)}`);
  lines.push(`shared terraform ${shortHash(doc['x-dozor-terraform'] ?? null)}`);
  lines.push(`document ${shortHash(doc)}`);
  return lines;
}

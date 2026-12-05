// Test support: one reviewable line per endpoint.
import { createHash } from 'node:crypto';
import { z } from 'zod';
import type { AuthMethod, Endpoint } from './common/index.ts';
import { nodeOf, rec } from './common/schema-walk.ts';

const authText = (a: AuthMethod): string => {
  switch (a.kind) {
    case 'session':
      return 'S';
    case 'bearer':
      return 'B';
    case 'api_token':
      return `T(${a.scopes.join('|')})`;
    case 'agent':
      return 'A';
    case 'public':
      return 'P';
    case 'path_token':
      return 'H';
    case 'action_token':
      return 'X';
  }
};

/** One line per endpoint: id, method, path, auth + scopes, every success response, role and action, flags, which schemas exist. */
export function tableRow(e: Endpoint): string {
  const responses = e.responses.map((r) => `${r.status}:${r.contentType}${r.binary ? ':bin' : ''}`).join(',');
  const hash = (s: z.ZodType, io: 'input' | 'output'): string =>
    // The fingerprint is the JSON Schema of the schema: a changed field, bound, enum value or pattern changes it.
    createHash('sha256').update(JSON.stringify(z.toJSONSchema(s, { io, unrepresentable: 'any' }))).digest('hex').slice(0, 8);
  const isEmpty = (n: ReturnType<typeof nodeOf>): boolean =>
    n === null || n.type === 'undefined' || (n.type === 'object' && Object.keys(rec(n.def['shape']) ?? {}).length === 0);
  const fp = (s: z.ZodType, io: 'input' | 'output'): string => {
    const n = nodeOf(s);
    return isEmpty(n) || n?.type === 'optional' ? '-' : hash(s, io);
  };
  // A request body may be optional (`X.optional()`), nullable or defaulted: the wrapper is peeled off and the inner schema is
  // fingerprinted, so a change of the inner schema shows in the row. The wrapper is marked (`?` optional, `N` nullable, `D` default),
  // so "optional X" and "required X" read differently.
  const bodyFp = (s: z.ZodType): string => {
    let cur: unknown = s;
    let mark = '';
    for (let n = nodeOf(cur); n !== null && (n.type === 'optional' || n.type === 'nullable' || n.type === 'default'); n = nodeOf(cur)) {
      mark += n.type === 'optional' ? '?' : n.type === 'nullable' ? 'N' : 'D';
      cur = n.def['innerType'];
    }
    if (mark === '') return fp(s, 'input');
    const inner = nodeOf(cur);
    return isEmpty(inner) ? '-' : `${mark}${hash(s, 'input')}`;
  };
  const flags = `${e.idempotent ? 'I' : '-'}${e.storeResponse ? 'R' : '-'}${e.audited ? 'A' : '-'}`;
  const schemas = `p${fp(e.params, 'input')}q${fp(e.query, 'input')}b${bodyFp(e.body)} ${e.responses.map((r, i) => `r${r.schema === null ? '-' : fp(i === 0 ? e.response : r.schema, 'output')}`).join('')}`;
  return `${e.id} ${e.method} ${e.path} auth=${e.auth.map(authText).join('+')} resp=${responses} role=${e.minRole ?? '-'}${Object.entries(e.fieldRoles).map(([f, r]) => ` ${f}:${r}`).join('')} action=${e.action === undefined ? '?' : (e.action ?? '-')} flags=${flags} ${schemas}`;
}


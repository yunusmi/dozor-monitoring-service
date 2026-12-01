// Test support: one reviewable line per endpoint.
import type { z } from 'zod';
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

/** One line per endpoint: id, method, path, auth + scopes, every success response, flags, which schemas exist. */
export function tableRow(e: Endpoint): string {
  const responses = e.responses.map((r) => `${r.status}:${r.contentType}${r.binary ? ':bin' : ''}`).join(',');
  const has = (s: z.ZodType): string => {
    const n = nodeOf(s);
    return n !== null && n.type !== 'undefined' && n.type !== 'optional' && !(n.type === 'object' && Object.keys(rec(n.def['shape']) ?? {}).length === 0) ? '1' : '0';
  };
  const flags = `${e.idempotent ? 'I' : '-'}${e.storeResponse ? 'R' : '-'}${e.audited ? 'A' : '-'}`;
  const schemas = `p${has(e.params)}q${has(e.query)}b${has(e.body)}`;
  return `${e.id} ${e.method} ${e.path} auth=${e.auth.map(authText).join('+')} resp=${responses} role=${e.minRole ?? '-'} flags=${flags} ${schemas}`;
}


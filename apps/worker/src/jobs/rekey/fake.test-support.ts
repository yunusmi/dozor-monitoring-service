// An in-memory stand-in of the tables the rekey job touches, answering exactly the statements of rekey.ts (anything else is an error).
// Each scope is one numbered transaction; every statement is recorded with the scope it ran in. The real statements run in
// rekey.integration.ts.
import type { Row } from '@dozor/database/client';
import {
  BACKUP_CODES_SQL,
  COMPANIES_SQL,
  COMPANY_SQL,
  EMAIL_CODES_SQL,
  HEARTBEAT_TOKEN_WRITE_SQL,
  HEARTBEAT_TOKENS_SQL,
  INVITE_ROWS_SQL,
  LOCK_COMPANY_SQL,
  MEMBERS_SQL,
  type Query,
  type RekeyStore,
  SECRET_VALUE_WRITE_SQL,
  SECRET_VALUES_SQL,
  TOTP_SQL,
  TOTP_WRITE_SQL,
} from './rekey.ts';

export const id = (n: number): string => `0190a5b0-0000-7000-8000-${String(n).padStart(12, '0')}`;

export interface SecretValue {
  readonly orgId: string;
  readonly id: string;
  readonly secretId: string;
  readonly envId: string | null;
  enc: Buffer;
}
export interface HeartbeatCheck {
  readonly orgId: string;
  readonly id: string;
  enc: Buffer;
}
export interface OutboxRow {
  readonly orgId: string;
  readonly id: number;
  readonly status: 'pending' | 'sent' | 'failed' | 'expired';
  readonly token: string | null;
}
export interface Audit {
  readonly table: 'audit_log' | 'account_audit_log';
  readonly owner: string;
  readonly values: readonly unknown[];
}
export interface Call {
  /** 'system', 'org:<id>' or 'user:<id>'. */
  readonly where: string;
  /** The number of the transaction. */
  readonly tx: number;
  readonly sql: string;
  readonly values: readonly unknown[];
}

export interface Fake {
  orgs: string[];
  secretValues: SecretValue[];
  checks: HeartbeatCheck[];
  outbox: OutboxRow[];
  members: { orgId: string; userId: string }[];
  totp: Map<string, Buffer>;
  /** user -> key id -> count, as the GROUP BY of the statement gives it. */
  backupCodes: Map<string, Record<string, number>>;
  emailCodes: Map<string, Record<string, number>>;
  /** Companies whose row is gone at the lock. */
  gone: Set<string>;
  /** Scopes (`org:<id>`, `user:<id>`, `system`) whose statements fail. */
  failing: Set<string>;
  /** Scopes whose transaction fails at the commit, after all its statements ran. */
  failCommit: Set<string>;
  /** Runs before every compare-and-set: a concurrent writer. */
  beforeWrite: (table: 'secret_values' | 'checks' | 'user_credentials', rowId: string) => void;
  audits: Audit[];
  calls: Call[];
  store: RekeyStore;
}

const after = (cursor: unknown, key: string): boolean => cursor === null || (typeof cursor === 'string' && key > cursor);
const limit = (values: readonly unknown[], index: number): number => Number(values[index]);
const same = (a: Buffer, b: unknown): boolean => Buffer.isBuffer(b) && a.equals(b);

export function fakeStore(): Fake {
  let transactions = 0;
  const f: Fake = {
    orgs: [],
    secretValues: [],
    checks: [],
    outbox: [],
    members: [],
    totp: new Map(),
    backupCodes: new Map(),
    emailCodes: new Map(),
    gone: new Set(),
    failing: new Set(),
    failCommit: new Set(),
    beforeWrite: () => undefined,
    audits: [],
    calls: [],
    store: {
      system: (fn) => fn(scope('system')),
      tenant: (orgId, fn) => commit(`org:${orgId}`, fn),
      user: (userId, fn) => commit(`user:${userId}`, fn),
    },
  };

  async function commit<T>(where: string, fn: (query: Query) => Promise<T>): Promise<T> {
    const result = await fn(scope(where));
    if (f.failCommit.has(where)) throw new Error('commit failed');
    return result;
  }

  function scope(where: string): Query {
    transactions += 1;
    const tx = transactions;
    return (sql, values = []) => {
      f.calls.push({ where, tx, sql, values });
      if (f.failing.has(where)) return Promise.reject(new Error('database down'));
      return Promise.resolve(answer(where, sql, values));
    };
  }

  function answer(where: string, sql: string, v: readonly unknown[]): Row[] {
    const [org, cursor] = v;
    switch (sql) {
      case COMPANIES_SQL:
        return [...f.orgs].sort().filter((o) => after(v[0], o)).slice(0, limit(v, 1)).map((o) => ({ id: o }));
      case COMPANY_SQL:
        return f.orgs.includes(String(org)) ? [{ id: org }] : [];
      case LOCK_COMPANY_SQL:
        return f.gone.has(String(org)) ? [] : [{ id: org }];
      case SECRET_VALUES_SQL:
        return f.secretValues
          .filter((r) => r.orgId === org && after(cursor, r.id))
          .sort((a, b) => (a.id < b.id ? -1 : 1))
          .slice(0, limit(v, 2))
          .map((r) => ({ id: r.id, secret_id: r.secretId, env_id: r.envId, value_enc: Buffer.from(r.enc) }));
      case SECRET_VALUE_WRITE_SQL: {
        f.beforeWrite('secret_values', String(v[1]));
        const row = f.secretValues.find((r) => r.orgId === org && r.id === v[1] && same(r.enc, v[3]));
        if (row === undefined || !Buffer.isBuffer(v[2])) return [];
        row.enc = Buffer.from(v[2]);
        f.audits.push({ table: 'audit_log', owner: String(org), values: [row.secretId, row.envId, ...v.slice(4)] });
        return [{ object_id: row.secretId }];
      }
      case HEARTBEAT_TOKENS_SQL:
        return f.checks
          .filter((r) => r.orgId === org && after(cursor, r.id))
          .sort((a, b) => (a.id < b.id ? -1 : 1))
          .slice(0, limit(v, 2))
          .map((r) => ({ id: r.id, heartbeat_token_enc: Buffer.from(r.enc) }));
      case HEARTBEAT_TOKEN_WRITE_SQL: {
        f.beforeWrite('checks', String(v[1]));
        const row = f.checks.find((r) => r.orgId === org && r.id === v[1] && same(r.enc, v[3]));
        if (row === undefined || !Buffer.isBuffer(v[2])) return [];
        row.enc = Buffer.from(v[2]);
        f.audits.push({ table: 'audit_log', owner: String(org), values: [row.id, ...v.slice(4)] });
        return [{ object_id: row.id }];
      }
      case INVITE_ROWS_SQL:
        return f.outbox
          .filter((r) => r.orgId === org && (cursor === null || r.id > Number(cursor)))
          .sort((a, b) => a.id - b.id)
          .slice(0, limit(v, 2))
          .map((r) => ({ id: String(r.id), status: r.status, token: r.token }));
      case MEMBERS_SQL:
        return f.members
          .filter((m) => m.orgId === org && after(cursor, m.userId))
          .sort((a, b) => (a.userId < b.userId ? -1 : 1))
          .slice(0, limit(v, 2))
          .map((m) => ({ user_id: m.userId }));
      case TOTP_SQL: {
        const enc = f.totp.get(String(v[0]));
        return enc === undefined ? [] : [{ totp_secret_enc: Buffer.from(enc) }];
      }
      case TOTP_WRITE_SQL: {
        const user = String(v[0]);
        f.beforeWrite('user_credentials', user);
        const enc = f.totp.get(user);
        if (enc === undefined || !same(enc, v[2]) || !Buffer.isBuffer(v[1])) return [];
        f.totp.set(user, Buffer.from(v[1]));
        f.audits.push({ table: 'account_audit_log', owner: user, values: v.slice(3) });
        return [{ id: 'audit' }];
      }
      case BACKUP_CODES_SQL:
      case EMAIL_CODES_SQL: {
        const counts = (sql === BACKUP_CODES_SQL ? f.backupCodes : f.emailCodes).get(String(v[0])) ?? {};
        return Object.entries(counts).map(([keyId, n]) => ({ key_id: keyId, n }));
      }
      default:
        throw new Error(`unexpected statement in ${where}`);
    }
  }

  return f;
}

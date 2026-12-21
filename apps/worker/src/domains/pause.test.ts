// The pieces of the sweep's pause (T-353) that are the worker's own: the coverage of a stored host, the decision of the limits, the replay
// of the pending revokes.
import type { Row } from '@dozor/database/client';
import { describe, expect, it } from 'vitest';
import {
  allowedUnconfirmed,
  CHECKS_PAGE_SQL,
  CLOUD_PAUSED_ACTION,
  coveredBy,
  LOCK_RUNNING_SQL,
  PAUSE_COMPANY_SQL,
  PAUSE_DONE_ACTION,
  PAUSE_ROWS_SQL,
  PAUSE_SQL,
  pausePending,
  PENDING_HORIZON_MS,
  PENDING_SQL,
  pendingMark,
  REVOKE_ACTIONS,
  SUBJECT_COUNT_SQL,
} from './pause.ts';

describe('coveredBy', () => {
  const confirmed = [
    { domain: 'example.com', method: 'dns' as const },
    { domain: 'files.example.org', method: 'file' as const },
  ];
  it('DNS covers the name and the names below it; a file only its host; as the API reads a host (case, a trailing dot)', () => {
    expect(coveredBy(confirmed, 'example.com')).toBe(true);
    expect(coveredBy(confirmed, 'db.example.com')).toBe(true);
    expect(coveredBy(confirmed, 'DB.Example.com.')).toBe(true);
    expect(coveredBy(confirmed, 'badexample.com')).toBe(false);
    expect(coveredBy(confirmed, 'files.example.org')).toBe(true);
    expect(coveredBy(confirmed, 'a.files.example.org')).toBe(false);
    expect(coveredBy(confirmed, '')).toBe(false);
    expect(coveredBy([], 'example.com')).toBe(false);
  });
});

describe('allowedUnconfirmed (core, 300 s and 20 checks)', () => {
  it('exactly at the minimum interval and one below the most checks is allowed; one below the interval or at the most is not', () => {
    expect(allowedUnconfirmed(300, 19)).toBe(true);
    expect(allowedUnconfirmed(299, 0)).toBe(false);
    expect(allowedUnconfirmed(300, 20)).toBe(false);
  });
  it('malformed numbers are never allowed', () => {
    expect(allowedUnconfirmed(Number.NaN, 0)).toBe(false);
    expect(allowedUnconfirmed(Number.POSITIVE_INFINITY, 0)).toBe(false);
    expect(allowedUnconfirmed(600, -1)).toBe(false);
    expect(allowedUnconfirmed(600, 1.5)).toBe(false);
  });
});

describe('pausePending: revokes replayed in their order', () => {
  const ORG = '00000000-0000-7000-8000-000000000001';
  const A = '00000000-0000-7000-8000-0000000000d1';
  const B = '00000000-0000-7000-8000-0000000000d2';
  const SERVICE = '00000000-0000-7000-8000-0000000000e1';
  const check = (n: number, host: string, interval: number): Record<string, unknown> => ({
    id: `00000000-0000-7000-8000-0000000000c${String(n)}`,
    service_id: SERVICE,
    kind: 'tcp',
    config: { host, port: 443 },
    interval_s: interval,
    run_from: ['fra'],
    env_ids: null,
    created_at: new Date(Date.UTC(2026, 11, 1, 0, n)),
  });
  const checks = [check(1, 'db.a.example', 60), check(2, 'db.b.example', 60), check(3, 'api.b.example', 300), check(4, 'db.kept.example', 60)];

  it('each check is paused for the revoke that made it unconfirmed; each revoke is marked done with its own count', async () => {
    const audits: [string, string, string, Record<string, unknown>][] = [];
    const query = (sql: string, values: readonly unknown[] = []): Promise<Row[]> => {
      if (sql === PAUSE_ROWS_SQL) {
        return Promise.resolve([
          { id: A, domain: 'a.example', method: 'dns', verified_at: null },
          { id: B, domain: 'b.example', method: 'dns', verified_at: null },
          { id: '00000000-0000-7000-8000-0000000000d3', domain: 'kept.example', method: 'dns', verified_at: new Date() },
        ]);
      }
      if (sql === PENDING_SQL) {
        return Promise.resolve([
          { id: A, domain: 'a.example', method: 'dns', revoked_at: new Date(Date.UTC(2026, 11, 10)) },
          { id: B, domain: 'b.example', method: 'dns', revoked_at: new Date(Date.UTC(2026, 11, 11)) },
        ]);
      }
      if (sql === SUBJECT_COUNT_SQL) return Promise.resolve([{ n: checks.length }]);
      if (sql === CHECKS_PAGE_SQL) return Promise.resolve(values[2] === null ? checks : []);
      if (sql === LOCK_RUNNING_SQL || sql === PAUSE_SQL) return Promise.resolve((values[1] as string[]).map((id) => ({ id })));
      return Promise.resolve([]);
    };
    const report = await pausePending(query, ORG, { at: new Date(Date.UTC(2026, 11, 12)) }, (action, objectType, objectId, diff) => {
      audits.push([action, objectType, objectId, diff]);
      return Promise.resolve();
    });
    // c1 (a, fast) for A; c2 (b, fast) for B; c3 (b, slow) counted and running; c4 on a confirmed domain untouched
    expect(report).toEqual({ domains: 2, paused: ['00000000-0000-7000-8000-0000000000c1', '00000000-0000-7000-8000-0000000000c2'] });
    expect(audits.filter(([action]) => action === CLOUD_PAUSED_ACTION).map(([, , id, diff]) => [id, (diff['after'] as Record<string, unknown>)['domain_id']])).toEqual([
      ['00000000-0000-7000-8000-0000000000c1', A],
      ['00000000-0000-7000-8000-0000000000c2', B],
    ]);
    expect(audits.filter(([action]) => action === PAUSE_DONE_ACTION).map(([, type, id, diff]) => [type, id, (diff['after'] as Record<string, unknown>)['checks_paused']])).toEqual([
      ['domain', A, 1],
      ['domain', B, 1],
    ]);
  });

  it('a revoked row deleted before its pause: the pending read is the audit entries alone, and the pause is done', async () => {
    // the statement reads the name and the method from the entry, never from domain_verifications (a deleted row is not there)
    expect(PENDING_SQL).not.toMatch(/domain_verifications/);
    expect(PENDING_SQL).toMatch(/'pause_domain'/);
    expect(PENDING_SQL).toMatch(/'pause_method'/);
    const paused: string[] = [];
    const query = (sql: string, values: readonly unknown[] = []): Promise<Row[]> => {
      // the row of A is gone: only a confirmed other domain is left
      if (sql === PAUSE_ROWS_SQL) return Promise.resolve([{ id: '00000000-0000-7000-8000-0000000000d3', domain: 'kept.example', method: 'dns', verified_at: new Date() }]);
      if (sql === PENDING_SQL) return Promise.resolve([{ id: A, domain: 'a.example', method: 'dns', revoked_at: new Date(Date.UTC(2026, 11, 10)) }]);
      if (sql === SUBJECT_COUNT_SQL) return Promise.resolve([{ n: checks.length }]);
      if (sql === CHECKS_PAGE_SQL) return Promise.resolve(values[2] === null ? checks : []);
      if (sql === LOCK_RUNNING_SQL) return Promise.resolve((values[1] as string[]).map((id) => ({ id })));
      if (sql === PAUSE_SQL) {
        paused.push(...(values[1] as string[]));
        return Promise.resolve((values[1] as string[]).map((id) => ({ id })));
      }
      return Promise.resolve([]);
    };
    const done: string[] = [];
    await pausePending(query, ORG, { at: new Date() }, (action, _type, id) => {
      if (action === PAUSE_DONE_ACTION) done.push(id);
      return Promise.resolve();
    });
    expect(paused).toEqual(['00000000-0000-7000-8000-0000000000c1']);
    expect(done).toEqual([A]);
  });

  it('the pending read is bounded by its horizon and asks for a domain name and a method', async () => {
    const seen: (readonly unknown[])[] = [];
    const query = (sql: string, values: readonly unknown[] = []): Promise<Row[]> => {
      if (sql === PENDING_SQL) seen.push(values);
      return Promise.resolve([]);
    };
    await pausePending(query, ORG, { at: new Date() }, () => Promise.resolve());
    expect(seen).toEqual([[ORG, REVOKE_ACTIONS, PAUSE_DONE_ACTION, PENDING_HORIZON_MS]]);
    expect(pendingMark('a.example', 'file')).toEqual({ checks_pause: 'pending', pause_domain: 'a.example', pause_method: 'file' });
  });

  it('nothing pending: the locks and one read, no check is read', async () => {
    const seen: string[] = [];
    const query = (sql: string): Promise<Row[]> => {
      seen.push(sql);
      return Promise.resolve([]);
    };
    await expect(pausePending(query, ORG, { at: new Date() }, () => Promise.resolve())).resolves.toEqual({ domains: 0, paused: [] });
    expect(seen).toEqual([PAUSE_COMPANY_SQL, PAUSE_ROWS_SQL, PENDING_SQL]);
  });
});

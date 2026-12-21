// CheckLoader with a stand-in database (T-353): a job of a check whose cloud runs were paused after it was published is not run, it
// answers no_data with the code, as every run the runner does not make; a running check is prepared as before. The statement itself
// is run against the slot database by runner.integration.ts and domains/pause.integration.ts.
import { randomBytes } from 'node:crypto';
import { parseKeyring } from '@dozor/crypto/keyring';
import type { AppDatabase, Scope } from '@dozor/database/client';
import { describe, expect, it } from 'vitest';
import type { RunJob } from '../jobs/job.ts';
import { silentLogger } from '../logger.ts';
import { runKey } from '../schedule/slots.ts';
import { CheckLoader } from './load.ts';

const ORG = '00000000-0000-4000-8000-000000000353';
const CHECK = '00000000-0000-4000-8000-000000003531';
const ENV = '00000000-0000-4000-8000-000000003532';
const SLOT = Date.UTC(2026, 11, 21, 12, 0, 0);
const job: RunJob = { v: 1, key: runKey(ORG, CHECK, ENV, 'fra', SLOT), orgId: ORG, checkId: CHECK, envId: ENV, location: 'fra', kind: 'tcp', slotAt: SLOT, expiresAt: SLOT + 60_000, timeoutMs: 5_000 };

const row = (over: Record<string, unknown> = {}): Record<string, unknown> => ({
  kind: 'tcp',
  config: { host: 'db.example.com', port: 5432 },
  interval_s: 60,
  timeout_ms: 5_000,
  run_from: ['fra'],
  env_ids: null,
  cloud_paused_reason: null,
  base_url: null,
  enabled: true,
  address_via: 'cloud',
  archived_at: null,
  env_found: true,
  service_env_found: true,
  ...over,
});

/** A database whose tenant scope answers the check statement with `rows`; it records the company of every scope. */
function database(rows: readonly Record<string, unknown>[]): { db: AppDatabase<unknown>; companies: string[] } {
  const companies: string[] = [];
  const db = {
    tenant: (orgId: string, _options: unknown, work: (scope: Scope<unknown>) => Promise<unknown>) => {
      companies.push(orgId);
      return work({ query: () => Promise.resolve([...rows]) } as unknown as Scope<unknown>);
    },
  } as unknown as AppDatabase<unknown>;
  return { db, companies };
}

const loader = (rows: readonly Record<string, unknown>[]) => {
  const { db, companies } = database(rows);
  return { loader: new CheckLoader({ db, keyring: parseKeyring(`k1:active:${randomBytes(32).toString('base64')}`), logger: silentLogger }), companies };
};
const never = new AbortController().signal;

describe('CheckLoader and the pause of cloud runs (T-353)', () => {
  it('a running check is prepared as a task', async () => {
    const { loader: l, companies } = loader([row()]);
    await expect(l.prepare(job, never)).resolves.toMatchObject({ kind: 'task', task: { kind: 'tcp', intervalS: 60, timeoutMs: 5_000 } });
    expect(companies).toEqual([ORG]);
  });

  it('a paused check is not run: no_data with check_not_runnable (reason=cloud_paused)', async () => {
    const { loader: l } = loader([row({ cloud_paused_reason: 'domain_revoked' })]);
    await expect(l.prepare(job, never)).resolves.toEqual({
      kind: 'result',
      result: expect.objectContaining({ outcome: 'no_data', error: 'check_not_runnable (reason=cloud_paused)' }) as unknown,
    });
  });

  it('a reason this version does not know is a pause as well (fail closed)', async () => {
    const { loader: l } = loader([row({ cloud_paused_reason: 'something_later' })]);
    await expect(l.prepare(job, never)).resolves.toMatchObject({ kind: 'result', result: { error: 'check_not_runnable (reason=cloud_paused)' } });
  });

  it('a location the check left is judged before the pause (the reason the run is not made is the older one)', async () => {
    const { loader: l } = loader([row({ run_from: ['hel'], cloud_paused_reason: 'domain_revoked' })]);
    await expect(l.prepare(job, never)).resolves.toMatchObject({ kind: 'result', result: { error: 'check_not_runnable (reason=location)' } });
  });
});

import type { AppDatabase, Row, Scope } from '@dozor/database/client';
import { describe, expect, it } from 'vitest';
import { IncidentEngine } from '../incidents/engine.ts';
import type { ResultLock, RoundToCreate } from '../incidents/store.ts';
import type { RunJob } from '../jobs/job.ts';
import type { Logger } from '../logger.ts';
import { runKey } from '../schedule/slots.ts';
import { ResultWriter, toRow } from './writer.ts';

const ORG = '0190a1b2-c3d4-7e5f-8a9b-000000000001';
const CHECK = '0190a1b2-c3d4-7e5f-8a9b-000000000002';
const ENV = '0190a1b2-c3d4-7e5f-8a9b-000000000003';
const job: RunJob = {
  v: 1,
  key: runKey(ORG, CHECK, ENV, 'msk', 1_000_000),
  orgId: ORG,
  checkId: CHECK,
  envId: ENV,
  location: 'msk',
  kind: 'tcp',
  slotAt: 1_000_000,
  expiresAt: 1_030_000,
  timeoutMs: 5_000,
};
const at = new Date(1_000_100);

describe('toRow', () => {
  it('keeps the location and the round of the job', () => {
    expect(
      toRow(job, { outcome: 'fail', latencyMs: 5000, status: null, error: 'timeout 5000 ms', payload: { phase: 'connect' } }, at),
    ).toEqual({
      time: at,
      checkId: CHECK,
      envId: ENV,
      location: 'msk',
      roundAt: new Date(1_000_000),
      outcome: 'fail',
      latencyMs: 5000,
      status: null,
      error: 'timeout 5000 ms',
      payload: { phase: 'connect' },
    });
  });

  it('bounds what the table would refuse instead of failing the job for ever', () => {
    const row = toRow(
      job,
      { outcome: 'ok', latencyMs: 1e9, status: 1.5, error: '😀'.repeat(1500), payload: { big: 'x'.repeat(50_000) } },
      at,
    );
    expect(row.latencyMs).toBe(600_000);
    expect(row.status).toBeNull();
    expect([...(row.error ?? '')]).toHaveLength(1000);
    expect(row.payload).toBeNull();
    expect(toRow(job, { outcome: 'ok', latencyMs: -3, status: 200, error: null, payload: null }, at).latencyMs).toBe(0);
    expect(
      toRow(job, { outcome: 'ok', latencyMs: Number.NaN, status: 200, error: null, payload: null }, at).latencyMs,
    ).toBeNull();
  });
});

// The engine's failure path of the one transaction (T-267): storeResultOnce also creates the planned round, so its failure is the
// engine's and is logged as incident.engine_gave_up; without a planned round it is the consumer's run.failed and is not logged here.
// The SQL itself runs in writer.statements.integration.ts; here the statements are a recording fake.
describe('ResultWriter.write when storeResultOnce fails', () => {
  const plan: RoundToCreate = {
    at: job.slotAt,
    deadlineAt: job.slotAt + 60_000,
    expected: [{ location: 'msk', source: 'cloud', offline: false }],
    trustedUntil: job.slotAt + 5_000,
  };

  /** The engine with a fixed plan; nothing after the insert is reached in these tests. */
  class PlannedEngine extends IncidentEngine {
    readonly #plan: RoundToCreate | null;
    readonly locks: ResultLock[] = [];

    constructor(planned: RoundToCreate | null) {
      super();
      this.#plan = planned;
    }

    override roundPlan(_scope: unknown, lock: ResultLock): Promise<RoundToCreate | null> {
      this.locks.push(lock);
      return Promise.resolve(this.#plan);
    }

    override afterStored(): never {
      throw new Error('afterStored is not reached when the insert fails');
    }
  }

  function setup(planned: RoundToCreate | null) {
    const failure = new Error('insert failed');
    const statements: { sql: string; values: readonly unknown[] }[] = [];
    const errors: { event: string; error: unknown; fields: unknown }[] = [];
    const query = (sql: string, values: readonly unknown[] = []): Promise<Row[]> => {
      statements.push({ sql, values });
      // The first statement is lockForResult (the due row and the company held, the check not read); the second is storeResultOnce.
      return statements.length === 1
        ? Promise.resolve([{ due_found: true, company_found: true, id: null }])
        : Promise.reject(failure);
    };
    const db = {
      tenant: (_org: string, _options: unknown, fn: (scope: Scope<unknown>) => Promise<unknown>) =>
        fn({ query } as unknown as Scope<unknown>),
    } as unknown as AppDatabase<unknown>;
    const logger: Logger = {
      info: () => undefined,
      warn: () => undefined,
      error: (event, error, fields) => errors.push({ event, error, fields }),
    };
    const engine = new PlannedEngine(planned);
    const writer = new ResultWriter(db, { engine, logger, now: () => 1_000_050, realtime: false });
    return { failure, statements, errors, engine, writer };
  }

  const result = { outcome: 'ok', latencyMs: 12, status: 200, error: null, payload: null } as const;

  it('logs incident.engine_gave_up with the check and environment when a round was planned, and rethrows', async () => {
    const { failure, statements, errors, engine, writer } = setup(plan);
    await expect(writer.write(job, result, at)).rejects.toBe(failure);
    expect(engine.locks).toEqual([{ due: true, company: true, check: null }]);
    expect(statements).toHaveLength(2);
    // The round is created by the failed statement itself: its deadline is one of the values.
    expect(statements[1]?.values).toContainEqual(new Date(plan.deadlineAt));
    expect(errors).toEqual([{ event: 'incident.engine_gave_up', error: failure, fields: { checkId: CHECK, envId: ENV } }]);
  });

  it('logs nothing when no round was planned (the failure is the consumer run.failed), and rethrows', async () => {
    const { failure, statements, errors, writer } = setup(null);
    await expect(writer.write(job, result, at)).rejects.toBe(failure);
    expect(statements).toHaveLength(2);
    expect(errors).toEqual([]);
  });
});

// T-220: a round whose input core cannot judge pages the company admins once: one outbox row (source round_invalid) in the transaction
// of the round, in the shape the notifier reads and plans; a duplicate of the round adds none.
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { IncidentEngine } from '../incidents/engine.ts';
import { INTERIM_ENGINE_PARAMS } from '../incidents/params.ts';
import { silentLogger } from '../logger.ts';
import { planAdminPage } from '../notifier/core/audience.ts';
import { readMessage } from '../notifier/core/payload.ts';
import { ResultWriter } from '../results/writer.ts';
import type { RunJob } from '../jobs/job.ts';
import type { RunResult } from '../runner/runner.ts';
import { runKey } from '../schedule/slots.ts';
import { type App, appDatabase, createCompany, removeAllChecks, type System, systemDatabase } from './support.ts';

let app: App;
let system: System;

beforeAll(() => {
  app = appDatabase();
  system = systemDatabase();
});
afterAll(async () => {
  await app.close();
  await system.close();
});
beforeEach(async () => {
  await removeAllChecks(app, system);
});

const INTERVAL_MS = 30_000;
const fail: RunResult = { outcome: 'fail', latencyMs: 12, status: 503, error: 'HTTP 503', payload: null };

// A policy value core refuses (params.unconfirmedCountsAs): every round is invalid, whatever its results.
const broken = { ...INTERIM_ENGINE_PARAMS, round: { ...INTERIM_ENGINE_PARAMS.round, unconfirmedCountsAs: 'bogus' as never } };

describe('round_invalid page', () => {
  it('writes exactly one outbox row the notifier accepts, and none for a duplicate round', async () => {
    const c = await createCompany(app, 1, ['fra']);
    const checkId = c.checkIds[0]!;
    const at = Math.floor((Date.now() - 3_600_000) / INTERVAL_MS) * INTERVAL_MS;
    const job = (location: 'fra'): RunJob => ({
      v: 1,
      key: runKey(c.orgId, checkId, c.envId, location, at),
      orgId: c.orgId,
      checkId,
      envId: c.envId,
      location,
      kind: 'http',
      slotAt: at,
      expiresAt: at + INTERVAL_MS,
      timeoutMs: 2_000,
    });
    await app.tenant(c.orgId, async ({ query }) => {
      await query('INSERT INTO check_due (org_id, check_id, due_at) VALUES ($1, $2, $3)', [c.orgId, checkId, new Date(Date.now() + 3_600_000)]);
    });
    const w = new ResultWriter(app, { engine: new IncidentEngine({ params: broken, logger: silentLogger }), now: () => at + 1_000 });
    const rows = () =>
      app.tenant(c.orgId, async ({ query }) => query("SELECT payload FROM outbox WHERE kind = 'notify' ORDER BY id", []));

    await w.write(job('fra'), fail, new Date(at + 100));
    const [row, ...more] = await rows();
    expect(more).toHaveLength(0);
    expect(row?.['payload']).toMatchObject({ v: 1, source: 'round_invalid', checkId, envId: c.envId, roundAt: at });

    const message = readMessage('notify', row?.['payload']);
    expect(message?.kind).toBe('round_invalid');
    if (message?.kind !== 'round_invalid') return;
    const person = {
      userId: '01890000-0000-7000-8000-0000000000b1',
      timeZone: 'Europe/Berlin',
      rules: [],
      contacts: [{ id: '01890000-0000-7000-8000-0000000000c1', type: 'email', value: 'me@example.test', verifiedAtMs: at - 1000 }],
    };
    const plan = planAdminPage({
      orgId: c.orgId,
      parentId: '1',
      subject: { type: 'round_invalid', checkId, envId: c.envId, roundAt: at, field: message.payload.field },
      admins: [person],
      senders: new Set(['email'] as const),
    });
    expect(plan.deliveries).toHaveLength(1);

    // The same round again (a redelivered job, a retried transaction): decided already, nothing more is paged.
    await w.write(job('fra'), fail, new Date(at + 200));
    expect(await rows()).toHaveLength(1);
  });
});

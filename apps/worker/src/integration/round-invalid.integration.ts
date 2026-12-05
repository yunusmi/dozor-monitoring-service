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
const ok: RunResult = { outcome: 'ok', latencyMs: 12, status: 200, error: null, payload: null };
const fail: RunResult = { outcome: 'fail', latencyMs: 12, status: 503, error: 'HTTP 503', payload: null };

// A policy value core refuses (params.unconfirmedCountsAs): every round is invalid, whatever its results.
const broken = { ...INTERIM_ENGINE_PARAMS, round: { ...INTERIM_ENGINE_PARAMS.round, unconfirmedCountsAs: 'bogus' as never } };

describe('round_invalid page', () => {
  it('pages once when a check turns invalid, again after a valid round, and never for a duplicate or stale round', async () => {
    const c = await createCompany(app, 1, ['fra']);
    const checkId = c.checkIds[0]!;
    const base = Math.floor((Date.now() - 3_600_000) / INTERVAL_MS) * INTERVAL_MS;
    const slot = (n: number): number => base + n * INTERVAL_MS;
    const job = (n: number): RunJob => ({
      v: 1,
      key: runKey(c.orgId, checkId, c.envId, 'fra', slot(n)),
      orgId: c.orgId,
      checkId,
      envId: c.envId,
      location: 'fra',
      kind: 'http',
      slotAt: slot(n),
      expiresAt: slot(n) + INTERVAL_MS,
      timeoutMs: 2_000,
    });
    await app.tenant(c.orgId, async ({ query }) => {
      await query('INSERT INTO check_due (org_id, check_id, due_at) VALUES ($1, $2, $3)', [c.orgId, checkId, new Date(Date.now() + 3_600_000)]);
    });
    let clock = 0;
    const writerOf = (params?: typeof broken) =>
      new ResultWriter(app, { engine: new IncidentEngine({ ...(params === undefined ? {} : { params }), logger: silentLogger }), now: () => clock });
    const invalidWriter = writerOf(broken);
    const validWriter = writerOf();
    const write = async (w: ResultWriter, n: number, result: RunResult): Promise<void> => {
      clock = Math.max(clock, slot(n) + 1_000);
      await w.write(job(n), result, new Date(slot(n) + 100));
    };
    const rows = () => app.tenant(c.orgId, async ({ query }) => query("SELECT payload FROM outbox WHERE kind = 'notify' ORDER BY id", []));

    await write(invalidWriter, 0, fail);
    const [row, ...more] = await rows();
    expect(more).toHaveLength(0);
    expect(row?.['payload']).toMatchObject({ v: 1, source: 'round_invalid', checkId, envId: c.envId, roundAt: slot(0) });

    // The row is what the notifier reads and plans.
    const message = readMessage('notify', row?.['payload']);
    expect(message?.kind).toBe('round_invalid');
    if (message?.kind !== 'round_invalid') return;
    const person = {
      userId: '01890000-0000-7000-8000-0000000000b1',
      timeZone: 'Europe/Berlin',
      rules: [],
      contacts: [{ id: '01890000-0000-7000-8000-0000000000c1', type: 'email', value: 'me@example.test', verifiedAtMs: slot(0) - 1000 }],
    };
    const plan = planAdminPage({
      orgId: c.orgId,
      parentId: '1',
      subject: { type: 'round_invalid', checkId, envId: c.envId, roundAt: slot(0), field: message.payload.field },
      admins: [person],
      senders: new Set(['email'] as const),
    });
    expect(plan.deliveries).toHaveLength(1);

    // Two more invalid rounds of the same run, and a duplicate of the last one: no page.
    await write(invalidWriter, 1, fail);
    await write(invalidWriter, 2, fail);
    await write(invalidWriter, 2, fail);
    expect(await rows()).toHaveLength(1);

    // A valid round re-arms the page: the next invalid round pages again (once).
    await write(validWriter, 3, ok);
    expect(await rows()).toHaveLength(1);
    await write(invalidWriter, 4, fail);
    await write(invalidWriter, 5, fail);
    const after = await rows();
    expect(after).toHaveLength(2);
    expect(after[1]?.['payload']).toMatchObject({ source: 'round_invalid', roundAt: slot(4) });

    // A late result of an old round (behind the cursor) and a duplicate add nothing.
    await write(invalidWriter, 0, fail);
    await write(invalidWriter, 4, fail);
    expect(await rows()).toHaveLength(2);
  });
});

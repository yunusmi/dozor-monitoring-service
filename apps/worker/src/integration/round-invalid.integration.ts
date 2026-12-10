// T-220: a round whose input core cannot judge pages the company admins once when a check turns invalid: one outbox row (source
// round_invalid) in the transaction of the round, read by the real notifier (relay, delivery consumer, fan-out, email sender) that
// mails every admin and owner once; a valid round (ok or blind) re-arms the page; a duplicate or stale round adds nothing.
import type { MailMessage } from '@dozor/mailer/mailer';
import { uuidv7 } from '@dozor/database/client';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { fieldOf, IncidentEngine } from '../incidents/engine.ts';
import { INTERIM_ENGINE_PARAMS } from '../incidents/params.ts';
import { RoundSweeper } from '../incidents/sweep.ts';
import type { RunJob } from '../jobs/job.ts';
import { silentLogger } from '../logger.ts';
import type { NotifierPolicy } from '../notifier/core/audience.ts';
import { DeliveryConsumer } from '../notifier/core/consumer.ts';
import { memoryLogger } from '../notifier/core/fakes.test-support.ts';
import { FanoutHandler } from '../notifier/core/fanout.ts';
import { roundInvalidPayload } from '../notifier/core/payload.ts';
import { OutboxRelay } from '../notifier/core/relay.ts';
import { assertNotifierTopology, DELIVER_QUEUE } from '../notifier/core/topology.ts';
import { EmailSender } from '../notifier/email/email.ts';
import { ResultWriter } from '../results/writer.ts';
import type { RunResult } from '../runner/runner.ts';
import { runKey } from '../schedule/slots.ts';
import { type App, appDatabase, broker, type Company, createCompany, removeAllChecks, type System, systemDatabase, waitFor, withAmqp } from './support.ts';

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

// A policy value core refuses (params.unconfirmedCountsAs): every round it decides is invalid, whatever its results.
const broken = { ...INTERIM_ENGINE_PARAMS, round: { ...INTERIM_ENGINE_PARAMS.round, unconfirmedCountsAs: 'bogus' as never } };

const notifierPolicy: NotifierPolicy = {
  routing: { kind: 'union' },
  shiftAndQuiet: { onlyOnShiftMutesCritical: false, onlyOnShiftMutesDirectlyNamed: false, quietHoursAction: 'postpone', postponedSteps: 'spread' },
  withoutRule: 'all_verified_contacts',
  recoveryPeople: 'current_step',
};

const q = async (c: Company, sql: string, values: unknown[] = []) => app.tenant(c.orgId, async ({ query }) => query(sql, values));

/** A member with one verified email contact (a user writes his own contacts: scope of the user). */
async function memberWithEmail(c: Company, role: string): Promise<{ userId: string; address: string }> {
  const userId = uuidv7();
  const address = `${role}-${userId}@example.test`;
  await app.tenant(c.orgId, { userId }, async ({ query }) => {
    await query("INSERT INTO users (id, email, locale, timezone) VALUES ($1, $2, 'ru', 'Europe/Moscow')", [userId, `${userId}@example.invalid`]);
    await query("INSERT INTO memberships (org_id, user_id, role, scope_kind, env_scope) VALUES ($1, $2, $3, 'all', '{}')", [c.orgId, userId, role]);
    await query("INSERT INTO user_contacts (user_id, id, type, value, verified_at) VALUES ($1, $2, 'email', $3, now())", [userId, uuidv7(), address]);
  });
  return { userId, address };
}

/** One company with a check run from two locations; rounds are written by `round`, on a 30 s grid. */
function scene(c: Company) {
  const checkId = c.checkIds[0]!;
  const base = Math.floor((Date.now() - 3_600_000) / INTERVAL_MS) * INTERVAL_MS;
  const slot = (n: number): number => base + n * INTERVAL_MS;
  let clock = 0;
  const job = (n: number, location: 'fra' | 'hel'): RunJob => ({
    v: 1,
    key: runKey(c.orgId, checkId, c.envId, location, slot(n)),
    orgId: c.orgId,
    checkId,
    envId: c.envId,
    location,
    kind: 'http',
    slotAt: slot(n),
    expiresAt: slot(n) + INTERVAL_MS,
    timeoutMs: 2_000,
  });
  const writerOf = (params?: typeof broken) =>
    new ResultWriter(app, { engine: new IncidentEngine({ ...(params === undefined ? {} : { params }), logger: silentLogger }), now: () => clock });
  const invalidWriter = writerOf(broken);
  const validWriter = writerOf();
  /** Writes round n: the results of `locations`, one after another. */
  const round = async (w: ResultWriter, n: number, result: RunResult, locations: readonly ('fra' | 'hel')[] = ['fra', 'hel']): Promise<void> => {
    clock = Math.max(clock, slot(n) + 1_000);
    for (const location of locations) await w.write(job(n, location), result, new Date(slot(n) + 100));
  };
  /** The round sweep (valid engine) at a time after the deadline of round n. */
  const sweepAfter = async (n: number): Promise<void> => {
    clock = Math.max(clock, slot(n) + INTERVAL_MS + 2_000 + INTERIM_ENGINE_PARAMS.roundSlackMs + 1);
    await new RoundSweeper({ system, app, engine: new IncidentEngine(), logger: silentLogger, now: () => clock }).tick();
  };
  return { checkId, slot, round, sweepAfter, invalidWriter, validWriter };
}

async function scheduleCheck(c: Company): Promise<void> {
  await q(c, 'INSERT INTO check_due (org_id, check_id, due_at) VALUES ($1, $2, $3)', [c.orgId, c.checkIds[0], new Date(Date.now() + 3_600_000)]);
}

describe('round_invalid page', () => {
  it('mails every admin once per run of invalid rounds; ok and blind rounds re-arm; duplicates and stale rounds add nothing', async () => {
    const c = await createCompany(app, 1, ['fra', 'hel']);
    await scheduleCheck(c);
    const owner = await memberWithEmail(c, 'owner');
    const admin = await memberWithEmail(c, 'admin');
    await memberWithEmail(c, 'engineer'); // not an admin: gets nothing
    const { checkId, slot, round, sweepAfter, invalidWriter, validWriter } = scene(c);
    // Pending rows of earlier tests of the slot are expired and the queue is emptied (integration files run one after another).
    await system.system(async ({ query }) => query("UPDATE outbox SET status = 'expired' WHERE status = 'pending'"));
    await withAmqp(async (model) => {
      const channel = await model.createChannel();
      await assertNotifierTopology(channel);
      await channel.purgeQueue(DELIVER_QUEUE);
      await channel.close();
    });

    const sent: MailMessage[] = [];
    const logger = memoryLogger();
    const email = new EmailSender({
      app,
      logger,
      messageIdDomain: 'notify.dozor.example',
      mailer: {
        send: (message) => {
          sent.push(message);
          return Promise.resolve({ status: 'sent', messageId: message.messageId ?? '', kind: 'notification' });
        },
      },
    });
    const b = broker('round-invalid-it-notifier');
    const consumer = new DeliveryConsumer({
      system,
      broker: b,
      logger,
      handlers: { fanout: new FanoutHandler({ app, logger, policy: notifierPolicy, senders: new Set(['email']) }), channels: { email } },
    });
    await b.start();
    await waitFor(() => Promise.resolve(consumer.subscribed), 10_000, 'the consumer to subscribe');
    const relay = new OutboxRelay({ system, broker: { get connected() { return b.connected; }, publish: (messages) => b.publish(messages) }, logger, tickMs: 50 });
    relay.start();
    const pages = async () => (await q(c, "SELECT payload FROM outbox WHERE payload->>'source' = 'round_invalid' ORDER BY id")).map((r) => r['payload']);
    /** Every page row and its mails are final: `mails` messages were sent, nothing is pending. */
    const delivered = async (mails: number): Promise<void> => {
      await waitFor(async () => {
        // realtime rows (results of the check) are drained by the realtime relay of a worker, not by this OutboxRelay (T-287)
        const pending = await q(c, "SELECT 1 FROM outbox WHERE status = 'pending' AND kind <> 'realtime'");
        return pending.length === 0 && sent.length === mails;
      }, 20_000, `${mails} mails to be sent`);
      // a little later nothing more has arrived
      await new Promise((resolve) => setTimeout(resolve, 500));
      expect(sent).toHaveLength(mails);
    };
    try {
      // 1. three invalid rounds (and a duplicate of the last): one page, one mail to each of the two admins
      await round(invalidWriter, 0, fail);
      await round(invalidWriter, 1, fail);
      await round(invalidWriter, 2, fail);
      await round(invalidWriter, 2, fail);
      expect(await pages()).toEqual([expect.objectContaining({ v: 1, source: 'round_invalid', checkId, envId: c.envId, roundAt: slot(0) })]);
      await delivered(2);
      expect(sent.map((m) => m.to).sort()).toEqual([admin.address, owner.address].sort());

      // 2. an ok round re-arms: the next invalid round pages again
      await round(validWriter, 3, ok);
      await round(invalidWriter, 4, fail);
      await round(invalidWriter, 5, fail);
      expect(await pages()).toHaveLength(2);
      await delivered(4);

      // 3. a blind round (one location silent, decided by the sweep at its deadline) pages nothing and re-arms as well
      await round(validWriter, 6, ok, ['fra']);
      await sweepAfter(6);
      const verdicts = await q(c, 'SELECT verdict, invalid FROM check_rounds WHERE check_id = $1 AND at = $2', [checkId, new Date(slot(6))]);
      expect(verdicts).toEqual([{ verdict: 'blind', invalid: false }]);
      expect(await pages()).toHaveLength(2);
      await round(invalidWriter, 7, fail);
      expect(await pages()).toHaveLength(3);
      await delivered(6);

      // 4. a late result of an old round (behind the cursor) adds nothing
      await round(invalidWriter, 0, fail);
      expect(await pages()).toHaveLength(3);
      await delivered(6);
      expect(new Set(sent.map((m) => m.messageId)).size).toBe(6);
      expect(JSON.stringify(logger.lines)).not.toMatch(/example\.test/);
    } finally {
      await relay.stop();
      await consumer.stop(2_000);
      await b.close();
    }
  });

  it('pages nobody in an archived environment and leaves the check armed: the first invalid round after a restore pages', async () => {
    const c = await createCompany(app, 1, ['fra', 'hel']);
    await scheduleCheck(c);
    await q(c, 'UPDATE environments SET archived_at = now() WHERE id = $1', [c.envId]);
    const { checkId, round, invalidWriter } = scene(c);
    const pages = async () => q(c, "SELECT 1 FROM outbox WHERE payload->>'source' = 'round_invalid'");
    await round(invalidWriter, 0, fail);
    await round(invalidWriter, 1, fail);
    expect(await q(c, 'SELECT invalid FROM check_rounds WHERE check_id = $1 ORDER BY at', [checkId])).toEqual([{ invalid: false }, { invalid: false }]);
    expect(await pages()).toHaveLength(0);
    await q(c, 'UPDATE environments SET archived_at = NULL WHERE id = $1', [c.envId]);
    await round(invalidWriter, 2, fail);
    await round(invalidWriter, 3, fail);
    expect(await pages()).toHaveLength(1);
    expect(await q(c, 'SELECT invalid FROM check_rounds WHERE check_id = $1 ORDER BY at', [checkId])).toEqual([
      { invalid: false },
      { invalid: false },
      { invalid: true },
      { invalid: true },
    ]);
  });
});

describe('fieldOf', () => {
  it('fits the schema of the page whatever the field is', () => {
    const base = { checkId: uuidv7(), envId: uuidv7(), roundAt: 0 };
    for (const field of ['', 'incident.status', 'x'.repeat(500), `${'a'.repeat(199)}\u{1F600}`, '\u{1F600}'.repeat(300)]) {
      const clamped = fieldOf(field);
      expect(clamped.length).toBeGreaterThanOrEqual(1);
      expect(clamped.length).toBeLessThanOrEqual(200);
      expect(() => roundInvalidPayload({ ...base, field: clamped })).not.toThrow();
      expect(JSON.parse(JSON.stringify(clamped))).toBe(clamped);
    }
  });
});

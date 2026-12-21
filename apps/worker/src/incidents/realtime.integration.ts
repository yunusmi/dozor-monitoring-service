// T-378 against the dev stand (slot DOZOR_IT_SLOT, e.g. t378a): every incident change the worker makes writes ONE realtime outbox row
// in the statement of the change, with the API.md event shape (`incident.opened|updated|escalated|resolved|event`, envelope of the
// company and the environment of the incident, data incident_id, number, status, severity), also under redelivered results, parallel
// writers, parallel timers and a rolled back transaction; the relay publishes it to `dozor.realtime` as the API ws relay reads it.
import type { ConsumeMessage } from 'amqplib';
import { uuidv7 } from '@dozor/database/client';
import { insertResults } from '@dozor/database/models/ops';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { Broker } from '../amqp/broker.ts';
import { assertRealtimeTopology, REALTIME_CHANNEL, REALTIME_EXCHANGE } from '../amqp/topology.ts';
import { Escalator } from '../escalation/escalator.ts';
import { INTERIM_ESCALATION_PARAMS } from '../escalation/params.ts';
import { EscalationTimer } from '../escalation/timer.ts';
import { AMQP_URL, type App, appDatabase, type Company, createCompany, removeAllChecks, type System, systemDatabase, withAmqp } from '../integration/support.ts';
import type { RunJob } from '../jobs/job.ts';
import { closeOrphans, closeOverAge } from '../jobs/janitor/tasks.ts';
import { type Logger, silentLogger } from '../logger.ts';
import { readRealtimePayload } from '../notifier/realtime/event.ts';
import { RealtimeRelay, realtimePublisher } from '../notifier/realtime/relay.ts';
import { ResultWriter } from '../results/writer.ts';
import type { RunResult } from '../runner/runner.ts';
import { runKey } from '../schedule/slots.ts';
import { IncidentEngine } from './engine.ts';
import { logRefusal, timelineWithEvent } from './realtime.ts';
import type { Statement } from './rows.ts';
import { lockCheckDue } from './store.ts';

let app: App;
let system: System;
beforeAll(() => {
  app = appDatabase();
  system = systemDatabase();
});

/** Open incidents of the slot are closed: a pass of the escalation timer sees only the incidents of its test. */
async function resolveOpenIncidents(): Promise<void> {
  const open = await system.system(async ({ query }) => query("SELECT DISTINCT org_id FROM incidents WHERE status <> 'resolved'"));
  for (const row of open) {
    const orgId = String(row['org_id']);
    await app.tenant(orgId, async ({ query }) => {
      await query("UPDATE incidents SET status = 'resolved', resolved_at = now(), escalate_at = NULL WHERE org_id = $1 AND status <> 'resolved'", [orgId]);
    });
  }
}

afterAll(async () => {
  await resolveOpenIncidents();
  await app.close();
  await system.close();
});

const INTERVAL_MS = 30_000;
const MIN = 60_000;
const DAY = 86_400_000;
const ok: RunResult = { outcome: 'ok', latencyMs: 12, status: 200, error: null, payload: null };
const fail: RunResult = { outcome: 'fail', latencyMs: 12, status: 503, error: 'HTTP 503', payload: null };

let base = 0;
let clock = 0;
const slot = (n: number): number => base + n * INTERVAL_MS;

beforeEach(async () => {
  await removeAllChecks(app, system);
  await resolveOpenIncidents();
  base = Math.floor((Date.now() - 3_600_000) / INTERVAL_MS) * INTERVAL_MS;
  clock = 0;
});

const q = async (c: Company, sql: string, values: unknown[] = []) => app.tenant(c.orgId, async ({ query }) => query(sql, values));

function jobOf(c: Company, checkId: string, envId: string, location: 'fra' | 'hel', slotAt: number): RunJob {
  return {
    v: 1,
    key: runKey(c.orgId, checkId, envId, location, slotAt),
    orgId: c.orgId,
    checkId,
    envId,
    location,
    kind: 'http',
    slotAt,
    expiresAt: slotAt + INTERVAL_MS,
    timeoutMs: 2_000,
  };
}

async function schedule(c: Company, checkIds: readonly string[] = c.checkIds): Promise<void> {
  for (const checkId of checkIds) {
    await q(c, 'INSERT INTO check_due (org_id, check_id, due_at) VALUES ($1, $2, $3)', [c.orgId, checkId, new Date(Date.now() + 3_600_000)]);
  }
}

const writer = (): ResultWriter => new ResultWriter(app, { engine: new IncidentEngine({ logger: silentLogger }), now: () => clock });

/** One round of a check in an environment: both locations, one after another. */
async function round(c: Company, checkId: string, n: number, outcomes: { fra: RunResult; hel: RunResult }, envId = c.envId): Promise<void> {
  clock = Math.max(clock, slot(n) + 1_000);
  const w = writer();
  for (const location of ['fra', 'hel'] as const) {
    expect(await w.write(jobOf(c, checkId, envId, location, slot(n)), outcomes[location], new Date(slot(n) + 100))).toBe('written');
  }
}

interface Ev {
  readonly type: string;
  readonly org_id: string;
  readonly env_id: string | null;
  readonly at: string;
  readonly data: Readonly<Record<string, unknown>>;
}

/** The incident events of the company in the order they were written; each must read as the relay reads it (the API relay's rules). */
async function incidentEvents(c: Company): Promise<Ev[]> {
  const rows = await q(c, "SELECT payload FROM outbox WHERE kind = 'realtime' AND payload->'event'->>'type' LIKE 'incident.%' ORDER BY id");
  return rows.map((row) => {
    const read = readRealtimePayload(c.orgId, row['payload']);
    if (!read.ok) throw new Error(`a stored incident event the relay refuses: ${read.code}`);
    return read.event;
  });
}
const typesOf = async (c: Company): Promise<string[]> => (await incidentEvents(c)).map((e) => e.type);
const iso = (ms: number): string => new Date(ms).toISOString();

describe('the incident engine writes one event per change (T-378)', () => {
  it('opened, updated while it fails on, resolved: the API.md shape with the stored number, in the environment of the incident', async () => {
    const c = await createCompany(app, 1);
    await schedule(c);
    const check = c.checkIds[0] ?? '';
    await round(c, check, 0, { fra: fail, hel: fail });
    // 1 of 2: the flapping guard holds, nothing changed, nothing for the panel
    expect(await incidentEvents(c)).toEqual([]);
    await round(c, check, 1, { fra: fail, hel: fail });
    const [row] = await q(c, 'SELECT id, number, severity FROM incidents');
    const id = String(row?.['id']);
    expect(row?.['number']).toBe(1);
    const data = (status: string) => ({ incident_id: id, number: 1, status, severity: row?.['severity'] });
    expect(await incidentEvents(c)).toEqual([{ type: 'incident.opened', org_id: c.orgId, env_id: c.envId, at: iso(slot(1) + 1_000), data: data('triggered') }]);
    // still failing: the row is touched (last alert, the alert count of the detail), the panel refetches it
    await round(c, check, 2, { fra: fail, hel: fail });
    // a round the quorum does not confirm closes it (Q-43)
    await round(c, check, 3, { fra: fail, hel: ok });
    expect(await incidentEvents(c)).toEqual([
      { type: 'incident.opened', org_id: c.orgId, env_id: c.envId, at: iso(slot(1) + 1_000), data: data('triggered') },
      { type: 'incident.updated', org_id: c.orgId, env_id: c.envId, at: iso(slot(2) + 1_000), data: data('triggered') },
      { type: 'incident.resolved', org_id: c.orgId, env_id: c.envId, at: iso(slot(3) + 1_000), data: data('resolved') },
    ]);
    // a healthy round of a closed incident changes nothing
    await round(c, check, 4, { fra: ok, hel: ok });
    expect(await incidentEvents(c)).toHaveLength(3);
  });

  it('a redelivered deciding result, and the results of a round written by two workers at once, open once and write ONE event', async () => {
    const c = await createCompany(app, 1);
    await schedule(c);
    const check = c.checkIds[0] ?? '';
    await round(c, check, 0, { fra: fail, hel: fail });
    clock = slot(1) + 1_000;
    const job = (location: 'fra' | 'hel'): RunJob => jobOf(c, check, c.envId, location, slot(1));
    const at = new Date(slot(1) + 100);
    // two worker instances, each result delivered twice
    const outcomes = await Promise.all([
      writer().write(job('fra'), fail, at),
      writer().write(job('hel'), fail, at),
      writer().write(job('hel'), fail, at),
      writer().write(job('fra'), fail, at),
    ]);
    expect(outcomes.filter((o) => o === 'written')).toHaveLength(2);
    expect(outcomes.filter((o) => o === 'duplicate')).toHaveLength(2);
    // and once more after the commit
    expect(await writer().write(job('hel'), fail, at)).toBe('duplicate');
    expect(await typesOf(c)).toEqual(['incident.opened']);
    expect(await q(c, 'SELECT 1 FROM incidents')).toHaveLength(1);
  });

  it('openings of several checks at once: each event carries the number its own incident took', async () => {
    const c = await createCompany(app, 5);
    await schedule(c);
    for (const check of c.checkIds) await round(c, check, 0, { fra: fail, hel: fail });
    await Promise.all(c.checkIds.map((check) => round(c, check, 1, { fra: fail, hel: fail })));
    const stored = new Map((await q(c, 'SELECT id, number FROM incidents')).map((r) => [String(r['id']), r['number']] as const));
    expect(stored.size).toBe(5);
    const events = await incidentEvents(c);
    expect(events.map((e) => e.type)).toEqual(Array.from({ length: 5 }, () => 'incident.opened'));
    for (const e of events) expect(e.data['number']).toBe(stored.get(String(e.data['incident_id'])));
    expect(new Set(events.map((e) => e.data['number']))).toEqual(new Set([1, 2, 3, 4, 5]));
  });

  it('env scope: an incident of another environment of the company is announced in THAT environment only, never company-wide', async () => {
    const c = await createCompany(app, 1);
    await q(c, 'UPDATE service_envs SET enabled = true WHERE org_id = $1 AND env_id = $2', [c.orgId, c.disabledEnvId]);
    await schedule(c);
    const check = c.checkIds[0] ?? '';
    for (const n of [0, 1]) await round(c, check, n, { fra: fail, hel: fail }, c.disabledEnvId);
    for (const n of [0, 1]) await round(c, check, n, { fra: ok, hel: ok });
    const events = await incidentEvents(c);
    expect(events.map((e) => [e.type, e.env_id])).toEqual([['incident.opened', c.disabledEnvId]]);
    const [row] = await q(c, 'SELECT env_id FROM incidents');
    expect(row?.['env_id']).toBe(c.disabledEnvId);
  });

  it('a change that rolls back writes no event; the retry writes one', async () => {
    const c = await createCompany(app, 1);
    await schedule(c);
    const check = c.checkIds[0] ?? '';
    await round(c, check, 0, { fra: fail, hel: fail });
    clock = slot(1) + 1_000;
    expect(await writer().write(jobOf(c, check, c.envId, 'fra', slot(1)), fail, new Date(slot(1) + 100))).toBe('written');
    // the deciding result, stored and given to the engine as the writer does; the transaction fails after the opening was written
    const engine = new IncidentEngine({ logger: silentLogger });
    let opened = 0;
    await expect(
      app.tenant(c.orgId, async ({ query }) => {
        expect(await lockCheckDue(query, c.orgId, check)).toBe(true);
        await insertResults(query, c.orgId, [
          { time: new Date(slot(1) + 100), checkId: check, envId: c.envId, location: 'hel', roundAt: new Date(slot(1)), outcome: 'fail', latencyMs: 12, status: 503, error: 'HTTP 503', payload: null },
        ]);
        opened = (await engine.afterResult({ query, orgId: c.orgId }, { checkId: check, envId: c.envId, roundAt: slot(1) }, clock)).opened;
        // inside the transaction the event is there, with the change
        expect(await query("SELECT 1 FROM outbox WHERE kind = 'realtime' AND payload->'event'->>'type' = 'incident.opened'")).toHaveLength(1);
        throw new Error('crash');
      }),
    ).rejects.toThrow('crash');
    expect(opened).toBe(1);
    expect(await incidentEvents(c)).toEqual([]);
    expect(await q(c, 'SELECT 1 FROM incidents')).toHaveLength(0);
    expect(await writer().write(jobOf(c, check, c.envId, 'hel', slot(1)), fail, new Date(slot(1) + 100))).toBe('written');
    expect(await typesOf(c)).toEqual(['incident.opened']);
  });
});

// ---- escalation ------------------------------------------------------------------------------------------------------------------

const T = Math.floor(Date.now() / MIN) * MIN - 3 * 60 * MIN;
const copy = (repeatTimes = 0) => ({
  policyId: 'p-it',
  version: 1,
  repeatTimes,
  repeatPauseMin: 15,
  levels: [0, 1, 2].map((i) => ({ delayMin: i === 2 ? 0 : 5, targets: [{ type: 'user', userId: uuidv7() }] })),
});

/** An incident told at T (step 0 sent), its timer at T + 5 min, as the engine leaves it after an opening. */
async function insertIncident(c: Company, checkId: string, snapshot: unknown = copy()): Promise<{ id: string; number: number }> {
  const id = uuidv7();
  const [row] = await q(
    c,
    `INSERT INTO incidents (org_id, id, number, kind, env_id, root_check_id, root_service_id, severity, status, title, started_at,
       escalate_at, last_step_at, last_notified_at, escalation_level, escalation_policy_snapshot, opened_round_at)
     VALUES ($1, $2, (SELECT coalesce(max(number), 0) + 1 FROM incidents WHERE org_id = $1), 'check', $3, $4, $5, 'warning', 'triggered',
       'gateway', $6, $7, $6, $6, 0, $8, $6)
     RETURNING number`,
    [c.orgId, id, c.envId, checkId, c.serviceId, new Date(T), new Date(T + 5 * MIN), JSON.stringify(snapshot)],
  );
  return { id, number: Number(row?.['number']) };
}

const timer = (now: number) =>
  new EscalationTimer({ system, app, escalator: new Escalator({ params: INTERIM_ESCALATION_PARAMS }), logger: silentLogger, now: () => now });

describe('the escalation timer writes one event per change (T-378)', () => {
  it('three timers at once page every step once and write ONE incident.escalated per incident, with its number', async () => {
    const c = await createCompany(app, 4);
    const incidents = [];
    for (const checkId of c.checkIds) incidents.push(await insertIncident(c, checkId));
    await Promise.all([timer(T + 5 * MIN).tick(), timer(T + 5 * MIN).tick(), timer(T + 5 * MIN).tick()]);
    const events = await incidentEvents(c);
    expect(events).toHaveLength(incidents.length);
    for (const incident of incidents) {
      expect(events.filter((e) => e.data['incident_id'] === incident.id)).toEqual([
        {
          type: 'incident.escalated',
          org_id: c.orgId,
          env_id: c.envId,
          at: iso(T + 5 * MIN),
          data: { incident_id: incident.id, number: incident.number, status: 'triggered', severity: 'warning' },
        },
      ]);
    }
    // a pass before the next step is due changes nothing
    await timer(T + 6 * MIN).tick();
    expect(await incidentEvents(c)).toHaveLength(incidents.length);
  });

  it('a timer transaction that fails after the UPDATE leaves no event; the next pass writes one', async () => {
    const c = await createCompany(app, 1);
    const { id } = await insertIncident(c, c.checkIds[0] ?? '');
    const e = new Escalator({ params: INTERIM_ESCALATION_PARAMS });
    await expect(
      app.tenant(c.orgId, async ({ query }) =>
        e.fire({ orgId: c.orgId, query: (sql, values) => (sql.startsWith('INSERT INTO outbox') ? Promise.reject(new Error('crash')) : query(sql, values)) }, id, T + 5 * MIN),
      ),
    ).rejects.toThrow('crash');
    expect(await incidentEvents(c)).toEqual([]);
    await timer(T + 5 * MIN).tick();
    expect(await typesOf(c)).toEqual(['incident.escalated']);
  });

  it('the end of the plan stops the timer: incident.updated (escalate_at is cleared), once', async () => {
    const c = await createCompany(app, 1);
    const { id } = await insertIncident(c, c.checkIds[0] ?? '');
    await q(c, 'UPDATE incidents SET escalation_level = 2, last_step_at = $2, escalate_at = $2 WHERE id = $1', [id, new Date(T + 10 * MIN)]);
    await timer(T + 11 * MIN).tick();
    await timer(T + 12 * MIN).tick();
    expect(await typesOf(c)).toEqual(['incident.updated']);
    const [row] = await q(c, 'SELECT escalate_at FROM incidents WHERE id = $1', [id]);
    expect(row?.['escalate_at']).toBeNull();
  });

  it('a timer that cannot be decided: the note to the admins reaches the panel once as incident.event, with the id of the note', async () => {
    const c = await createCompany(app, 1);
    const { id } = await insertIncident(c, c.checkIds[0] ?? '', copy(-1));
    await timer(T + 5 * MIN).tick();
    await timer(T + 6 * MIN).tick();
    const [note] = await q(c, "SELECT id FROM incident_events WHERE incident_id = $1 AND type = 'note'", [id]);
    expect(await incidentEvents(c)).toEqual([
      { type: 'incident.event', org_id: c.orgId, env_id: c.envId, at: iso(T + 5 * MIN), data: { incident_id: id, event_id: note?.['id'], event_type: 'note' } },
    ]);
  });
});

// ---- timeline entries outside the engine (the mail note, the automatic status page update) -----------------------------------------

describe('a timeline entry writes its incident.event in its own statement (T-378)', () => {
  it('the env of the incident and the instant of the entry; a transaction that rolls back after it leaves neither', async () => {
    const c = await createCompany(app, 1);
    const { id } = await insertIncident(c, c.checkIds[0] ?? '');
    const note = (eventId: string): Statement =>
      timelineWithEvent(
        c.orgId,
        {
          insert: {
            sql: `INSERT INTO incident_events (org_id, id, incident_id, type, actor_id, data) VALUES ($1, $2, $3, 'note', NULL, $4::jsonb)`,
            values: [c.orgId, eventId, id, JSON.stringify({ kind: 'delivery_unknown', channel: 'email', outboxId: '1' })],
          },
          incidentId: id,
          eventId,
          eventType: 'note',
        },
        logRefusal(silentLogger, 'incident.event'),
      );
    const crashed = note(uuidv7());
    await expect(
      app.tenant(c.orgId, async ({ query }) => {
        await query(crashed.sql, crashed.values);
        throw new Error('crash');
      }),
    ).rejects.toThrow('crash');
    expect(await incidentEvents(c)).toEqual([]);
    const eventId = uuidv7();
    const written = note(eventId);
    await q(c, written.sql, [...written.values]);
    const [row] = await q(c, 'SELECT at FROM incident_events WHERE id = $1', [eventId]);
    const at = row?.['at'];
    if (!(at instanceof Date)) throw new Error('no entry');
    expect(await incidentEvents(c)).toEqual([
      { type: 'incident.event', org_id: c.orgId, env_id: c.envId, at: at.toISOString(), data: { incident_id: id, event_id: eventId, event_type: 'note' } },
    ]);
  });
});

// ---- janitor ---------------------------------------------------------------------------------------------------------------------

describe('the janitor closings (T-378)', () => {
  const dbNow = async (c: Company): Promise<number> => {
    const [row] = await q(c, "SELECT date_trunc('milliseconds', statement_timestamp()) AS now_at");
    const now = row?.['now_at'];
    if (!(now instanceof Date)) throw new Error('no clock');
    return now.getTime();
  };
  const oldIncident = async (c: Company, checkId: string, startedAt: number): Promise<{ id: string; number: number }> => {
    const id = uuidv7();
    const [row] = await q(
      c,
      `INSERT INTO incidents (org_id, id, number, kind, env_id, root_check_id, root_service_id, severity, status, title, started_at,
         last_alert_at, escalation_policy_snapshot, opened_round_at)
       VALUES ($1, $2, (SELECT coalesce(max(number), 0) + 1 FROM incidents WHERE org_id = $1), 'check', $3, $4, $5, 'critical', 'triggered',
         'gateway', $6, $6, $7, $6)
       RETURNING number`,
      [c.orgId, id, c.envId, checkId, c.serviceId, new Date(startedAt), JSON.stringify(copy())],
    );
    return { id, number: Number(row?.['number']) };
  };
  const logger: Logger = silentLogger;

  it('with the logger an orphan closing writes ONE incident.resolved with its number; a second run writes none; with null none', async () => {
    const c = await createCompany(app, 2);
    const [gone, other] = c.checkIds as [string, string];
    const at = await dbNow(c);
    const orphan = await oldIncident(c, gone, at - 9 * DAY);
    const silent = await oldIncident(c, other, at - 9 * DAY);
    await q(c, 'DELETE FROM checks WHERE org_id = $1', [c.orgId]);
    const input = { at, orphanDays: 7, ackOnResolve: 'leave_null' as const, limit: 1, newId: uuidv7, realtime: null };
    // one page each (limit 1): the first with the logger, the second with realtime null (no event)
    expect(await app.tenant(c.orgId, ({ query }) => closeOrphans(query, c.orgId, { ...input, realtime: logger }))).toMatchObject({ closed: 1 });
    expect(await app.tenant(c.orgId, ({ query }) => closeOrphans(query, c.orgId, input))).toMatchObject({ closed: 1 });
    expect(await app.tenant(c.orgId, ({ query }) => closeOrphans(query, c.orgId, { ...input, realtime: logger }))).toMatchObject({ closed: 0 });
    const first = [orphan, silent].sort((a, b) => (a.id < b.id ? -1 : 1))[0];
    expect(await incidentEvents(c)).toEqual([
      { type: 'incident.resolved', org_id: c.orgId, env_id: c.envId, at: iso(at), data: { incident_id: first?.id, number: first?.number, status: 'resolved', severity: 'critical' } },
    ]);
  });

  it('with the logger an age closing (max_open_days) writes ONE incident.resolved', async () => {
    const c = await createCompany(app, 1);
    const at = await dbNow(c);
    const old = await oldIncident(c, c.checkIds[0] ?? '', at - 40 * DAY);
    const input = { at, maxOpenDays: 30, envMaxOpenDays: new Map<string, number | null>(), ackOnResolve: 'leave_null' as const, limit: 10, newId: uuidv7, realtime: logger };
    expect(await app.tenant(c.orgId, ({ query }) => closeOverAge(query, c.orgId, input))).toMatchObject({ closed: 1 });
    expect(await app.tenant(c.orgId, ({ query }) => closeOverAge(query, c.orgId, input))).toMatchObject({ closed: 0 });
    expect((await incidentEvents(c)).map((e) => [e.type, e.data['incident_id'], e.data['number']])).toEqual([['incident.resolved', old.id, old.number]]);
  });
});

// ---- at the broker ---------------------------------------------------------------------------------------------------------------

describe('at the broker (T-378)', () => {
  it('an opening reaches an API-style queue on dozor.realtime: routing key event.<org_id>, {kind: event, event} with the stored number', async () => {
    // earlier pending realtime rows of the slot would be published first
    await system.system(async ({ query }) => query("DELETE FROM outbox WHERE status = 'pending' AND kind = 'realtime'"));
    const c = await createCompany(app, 1);
    await schedule(c);
    const check = c.checkIds[0] ?? '';
    for (const n of [0, 1]) await round(c, check, n, { fra: fail, hel: fail });
    const [row] = await q(c, 'SELECT id, severity FROM incidents');

    const b = new Broker({
      url: AMQP_URL,
      logger: silentLogger,
      connectionName: 'worker-it-t378',
      backoff: { initialMs: 50, maxMs: 500, factor: 2 },
      isolated: { [REALTIME_CHANNEL]: assertRealtimeTopology },
    });
    await b.start();
    try {
      await withAmqp(async (model) => {
        const channel = await model.createChannel();
        await channel.assertExchange(REALTIME_EXCHANGE, 'topic', { durable: true });
        const queue = await channel.assertQueue('', { exclusive: true, autoDelete: true, durable: false });
        await channel.bindQueue(queue.queue, REALTIME_EXCHANGE, `event.${c.orgId}`);
        const received: ConsumeMessage[] = [];
        await channel.consume(queue.queue, (message) => {
          if (message !== null) received.push(message);
        }, { noAck: true });
        const relay = new RealtimeRelay({ system, broker: realtimePublisher(b), logger: silentLogger });
        expect(await relay.tick()).toMatchObject({ invalid: 0, publishFailed: false });
        const incidentMessages = (): unknown[] =>
          received.map((m) => JSON.parse(String(m.content)) as { event: { type: string } }).filter((m) => m.event.type.startsWith('incident.'));
        const deadline = Date.now() + 5_000;
        while (incidentMessages().length === 0 && Date.now() < deadline) await new Promise((resolve) => setTimeout(resolve, 50));
        expect(received.every((m) => m.fields.routingKey === `event.${c.orgId}`)).toBe(true);
        expect(incidentMessages()).toEqual([
          {
            kind: 'event',
            event: {
              type: 'incident.opened',
              org_id: c.orgId,
              env_id: c.envId,
              at: iso(slot(1) + 1_000),
              data: { incident_id: row?.['id'], number: 1, status: 'triggered', severity: row?.['severity'] },
            },
          },
        ]);
      });
    } finally {
      await b.close();
    }
  });
});

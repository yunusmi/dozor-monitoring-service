// The escalation timer, a person's escalation and the on-call resolver against the dev stand (slot DOZOR_IT_SLOT, e.g. t051): timers
// are rows (incidents.escalate_at), an ack clears them in its own transaction, two workers and a person race the timer.
import { acknowledge, type Incident } from '@dozor/core/incidents';
import type { MailMessage } from '@dozor/mailer/mailer';
import { type PolicySnapshot, readSnapshot, type Target } from '@dozor/core/oncall';
import { uuidv7 } from '@dozor/database/client';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { EngineConflict, retryOnConflict } from '../incidents/conflict.ts';
import { IncidentEngine } from '../incidents/engine.ts';
import { changeStatement, eventsStatement, INCIDENT_COLUMNS, toIncident } from '../incidents/rows.ts';
import { type App, appDatabase, broker, type Company, createCompany, type System, systemDatabase, waitFor, withAmqp } from '../integration/support.ts';
import type { RunJob } from '../jobs/job.ts';
import { silentLogger } from '../logger.ts';
import type { NotifierPolicy } from '../notifier/core/audience.ts';
import { DeliveryConsumer } from '../notifier/core/consumer.ts';
import { memoryLogger } from '../notifier/core/fakes.test-support.ts';
import { FanoutHandler } from '../notifier/core/fanout.ts';
import { readMessage } from '../notifier/core/payload.ts';
import { OutboxRelay } from '../notifier/core/relay.ts';
import { assertNotifierTopology, DELIVER_QUEUE } from '../notifier/core/topology.ts';
import { EmailSender } from '../notifier/email/email.ts';
import { ResultWriter } from '../results/writer.ts';
import { runKey } from '../schedule/slots.ts';
import { Escalator } from './escalator.ts';
import { type EscalationParams, INTERIM_ESCALATION_PARAMS } from './params.ts';
import { OnCallResolver } from './resolver.ts';
import { EscalationTimer } from './timer.ts';

let app: App;
let system: System;

beforeAll(() => {
  app = appDatabase();
  system = systemDatabase();
});
/** Every open incident of the slot is closed: a pass of the timer sees only the incidents of its test. */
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
  // The incidents this file leaves open (one is due with a copy the timer refuses) are not swept by the timer of a later file (T-278).
  await resolveOpenIncidents();
  await app.close();
  await system.close();
});

beforeEach(resolveOpenIncidents);

const MIN = 60_000;
const T = Math.floor(Date.now() / MIN) * MIN - 3 * 60 * MIN;

const escalator = (params: EscalationParams = INTERIM_ESCALATION_PARAMS) => new Escalator({ params });
const timer = (now: () => number, e: Escalator = escalator()) => new EscalationTimer({ system, app, escalator: e, logger: silentLogger, now });

const users = (n: number) => Array.from({ length: n }, () => uuidv7());
/** Three levels, 5 minutes apart, no repeat. */
const copy = (targets: readonly (readonly Target[])[], over: Partial<PolicySnapshot> = {}): PolicySnapshot => ({
  policyId: 'p-it',
  version: 1,
  repeatTimes: 0,
  repeatPauseMin: 15,
  levels: targets.map((t, i) => ({ delayMin: i === targets.length - 1 ? 0 : 5, targets: t })),
  ...over,
});
const userTargets = (ids: readonly string[]): Target[][] => ids.map((userId) => [{ type: 'user', userId }]);

interface NewIncident {
  readonly checkId: string;
  readonly snapshot?: PolicySnapshot;
  readonly escalateAt?: number | null;
  readonly lastStepAt?: number | null;
  readonly level?: number;
  readonly status?: 'triggered' | 'acknowledged';
  readonly maintenance?: boolean;
  /** The severity of the incident; default 'critical'. */
  readonly severity?: 'warning' | 'critical';
}

/** An incident told at T (step 0 sent), its timer at T + 5 min, as the engine leaves it after an opening. */
async function insertIncident(c: Company, n: NewIncident): Promise<string> {
  const id = uuidv7();
  const told = n.lastStepAt === undefined ? T : n.lastStepAt;
  const escalateAt = n.escalateAt === undefined ? T + 5 * MIN : n.escalateAt;
  await app.tenant(c.orgId, async ({ query }) => {
    await query(
      `INSERT INTO incidents (org_id, id, number, kind, env_id, root_check_id, root_service_id, severity, status, title, started_at,
         escalate_at, last_step_at, last_notified_at, escalation_level, maintenance, acked_at, escalation_policy_snapshot, opened_round_at)
       VALUES ($1, $2, (SELECT coalesce(max(number), 0) + 1 FROM incidents WHERE org_id = $1), 'check', $3, $4, $5, $14, $6, 'gateway',
         $7, $8, $9, $9, $10, $11, $12, $13, $7)`,
      [
        c.orgId,
        id,
        c.envId,
        n.checkId,
        c.serviceId,
        n.status ?? 'triggered',
        new Date(T),
        escalateAt === null ? null : new Date(escalateAt),
        told === null ? null : new Date(told),
        n.level ?? 0,
        n.maintenance ?? false,
        n.status === 'acknowledged' ? new Date(T) : null,
        JSON.stringify(n.snapshot ?? copy(userTargets(users(3)))),
        n.severity ?? 'critical',
      ],
    );
  });
  return id;
}

const q = async (c: Company, sql: string, values: unknown[] = []) => app.tenant(c.orgId, async ({ query }) => query(sql, values));
const outbox = async (c: Company, incidentId?: string) =>
  (await q(c, "SELECT payload FROM outbox WHERE kind = 'notify' ORDER BY id"))
    .map((r) => r['payload'] as Record<string, unknown>)
    .filter((p) => incidentId === undefined || p['incidentId'] === incidentId);
const stateOf = async (c: Company, id: string) => {
  const [row] = await q(c, 'SELECT status, escalated, escalation_level, escalation_plan_base, escalate_at FROM incidents WHERE id = $1', [id]);
  const at = row?.['escalate_at'];
  return {
    status: row?.['status'],
    escalated: row?.['escalated'],
    level: row?.['escalation_level'],
    planBase: row?.['escalation_plan_base'],
    escalateAt: at instanceof Date ? at.getTime() : null,
  };
};
/** The events of one decision share their instant, and their ids are not ordered within one millisecond: by instant, then type. */
const eventsOf = async (c: Company, id: string) =>
  (await q(c, 'SELECT type, data FROM incident_events WHERE incident_id = $1 ORDER BY at, type', [id])).map((r) => {
    const data = r['data'] as Record<string, unknown>;
    const part = (key: string): string => (data[key] === undefined ? '' : `:${JSON.stringify(data[key]).replaceAll('"', '')}`);
    return `${String(r['type'])}${part('reason')}${part('index')}`;
  });

/** A member of the company (a membership row is inserted by the user who joins, tenant_join). */
async function member(c: Company, role: string, scope: readonly string[] = []): Promise<string> {
  const userId = uuidv7();
  await app.tenant(c.orgId, { userId }, async ({ query }) => {
    await query("INSERT INTO users (id, email, locale, timezone) VALUES ($1, $2, 'ru', 'Europe/Moscow')", [userId, `${userId}@example.invalid`]);
    await query('INSERT INTO memberships (org_id, user_id, role, scope_kind, env_scope) VALUES ($1, $2, $3, $4, $5)', [
      c.orgId,
      userId,
      role,
      scope.length === 0 ? 'all' : 'list',
      scope,
    ]);
  });
  return userId;
}

/**
 * The ack of a person as the API must write it (T-055): core `acknowledge` (status, acked_at, acked_by and escalate_at = NULL: every
 * timer of the incident is cancelled) as ONE conditional UPDATE with its event, in one transaction. Signals for the race tests:
 * `beforeUpdate` gets the row the decision was made on, `afterUpdate` says the UPDATE holds the row, `hold` keeps the transaction open.
 */
interface AckSignals {
  readonly hold?: Promise<void>;
  readonly beforeUpdate?: (read: Incident) => void;
  readonly afterUpdate?: () => void;
}

async function ack(c: Company, incidentId: string, actorId: string, at: number, signals: AckSignals = {}): Promise<string> {
  return retryOnConflict(() =>
    app.tenant(c.orgId, async ({ query }) => {
      const [row] = await query(`SELECT ${INCIDENT_COLUMNS} FROM incidents WHERE org_id = $1 AND id = $2`, [c.orgId, incidentId]);
      if (row === undefined) throw new Error('no incident');
      const read = toIncident(row);
      const decision = acknowledge(read, { at, actorId });
      if (decision.kind !== 'changed') return decision.kind;
      const update = changeStatement(c.orgId, decision);
      signals.beforeUpdate?.(read);
      if ((await query(update.sql, update.values)).length === 0) throw new EngineConflict('incident');
      signals.afterUpdate?.();
      const events = eventsStatement(c.orgId, incidentId, decision.events, () => uuidv7());
      if (events !== null) await query(events.sql, events.values);
      if (signals.hold !== undefined) await signals.hold;
      return 'acked';
    }),
  );
}

function gate(): { readonly open: () => void; readonly wait: Promise<void> } {
  let open = (): void => undefined;
  const wait = new Promise<void>((resolve) => {
    open = resolve;
  });
  return { open, wait };
}

describe('escalation timer', () => {
  it('pages the due step: escalated and the next timer are written with the outbox row; a restarted worker goes on from the rows', async () => {
    const c = await createCompany(app, 1);
    const [a, b, ch] = users(3);
    const id = await insertIncident(c, { checkId: c.checkIds[0]!, snapshot: copy([[{ type: 'user', userId: a! }], [{ type: 'user', userId: b! }], [{ type: 'channel', channelId: ch! }]]) });
    expect(await timer(() => T + 4 * MIN).tick()).toMatchObject({ sent: 0 });
    expect(await outbox(c)).toEqual([]);

    await timer(() => T + 5 * MIN).tick();
    expect(await stateOf(c, id)).toEqual({ status: 'triggered', escalated: true, level: 1, planBase: 0, escalateAt: T + 10 * MIN });
    expect(await outbox(c, id)).toEqual([
      { v: 1, source: 'incident', incidentId: id, envId: c.envId, severity: 'critical', reason: 'escalation', audience: 'escalation', index: 1, planBase: 0 },
    ]);
    expect(await eventsOf(c, id)).toEqual(['escalated:1', 'notified:escalation:1']);

    // A new process (restart) at the same instant finds nothing due; later it pages the next level from the stored row.
    await timer(() => T + 5 * MIN + 1_000).tick();
    expect(await outbox(c, id)).toHaveLength(1);
    await timer(() => T + 10 * MIN).tick();
    expect(await stateOf(c, id)).toMatchObject({ level: 2, escalateAt: null });
    await timer(() => T + 60 * MIN).tick();
    expect((await outbox(c, id)).map((m) => m['index'])).toEqual([1, 2]);
  });

  it('a timer that came due while no worker ran pages one step and arms the next from now, never a burst', async () => {
    const c = await createCompany(app, 1);
    const id = await insertIncident(c, { checkId: c.checkIds[0]! });
    const now = T + 150 * MIN;
    await timer(() => now).tick();
    expect(await stateOf(c, id)).toMatchObject({ level: 1, escalateAt: now + 5 * MIN });
    expect(await outbox(c, id)).toHaveLength(1);
  });

  it('a transaction that fails after the UPDATE leaves the timer due and sends nothing; the next pass sends once', async () => {
    const c = await createCompany(app, 1);
    const id = await insertIncident(c, { checkId: c.checkIds[0]! });
    const e = escalator();
    await expect(
      app.tenant(c.orgId, async ({ query }) =>
        e.fire(
          {
            orgId: c.orgId,
            query: (sql, values) => (sql.startsWith('INSERT INTO outbox') ? Promise.reject(new Error('crash')) : query(sql, values)),
          },
          id,
          T + 5 * MIN,
        ),
      ),
    ).rejects.toThrow('crash');
    expect(await stateOf(c, id)).toEqual({ status: 'triggered', escalated: false, level: 0, planBase: 0, escalateAt: T + 5 * MIN });
    expect(await eventsOf(c, id)).toEqual([]);
    await timer(() => T + 5 * MIN).tick();
    expect(await outbox(c, id)).toHaveLength(1);
    expect(await stateOf(c, id)).toMatchObject({ escalated: true, level: 1 });
  });

  it('a timer that cannot be decided pages the admins once (reason escalation_invalid) and stays due for a person to look at', async () => {
    const c = await createCompany(app, 1);
    // A copy core refuses (readSnapshot: repeatTimes must be a count).
    const id = await insertIncident(c, { checkId: c.checkIds[0]!, snapshot: copy(userTargets(users(3)), { repeatTimes: -1 }) });
    expect(await timer(() => T + 5 * MIN).tick()).toMatchObject({ sent: 0 });
    // A new process (a restart, or another worker) does not page again: the note event marks it.
    await timer(() => T + 6 * MIN).tick();
    expect(await outbox(c, id)).toEqual([
      { v: 1, source: 'incident', incidentId: id, envId: c.envId, severity: 'critical', reason: 'escalation_invalid', audience: 'admins' },
    ]);
    expect(await eventsOf(c, id)).toEqual(['note']);
    expect(await stateOf(c, id)).toMatchObject({ escalated: false, level: 0, escalateAt: T + 5 * MIN });
  });

  it('two workers sweeping at once send every step once', async () => {
    const c = await createCompany(app, 12);
    const ids = [];
    for (const checkId of c.checkIds) ids.push(await insertIncident(c, { checkId }));
    const now = () => T + 5 * MIN;
    await Promise.all([timer(now).tick(), timer(now).tick(), timer(now).tick()]);
    for (const id of ids) {
      expect(await outbox(c, id)).toHaveLength(1);
      expect(await stateOf(c, id)).toMatchObject({ level: 1, escalateAt: T + 10 * MIN });
    }
  });
});

describe('ack cancels every timer in one transaction', () => {
  it('an ack holding the row: the timer skips it, the ack commits status and escalate_at = NULL together, nothing is sent', async () => {
    const c = await createCompany(app, 1);
    const actor = await member(c, 'engineer');
    const id = await insertIncident(c, { checkId: c.checkIds[0]! });
    const held = gate();
    const updated = gate();
    const acking = ack(c, id, actor, T + 5 * MIN, { hold: held.wait, afterUpdate: updated.open });
    // The ack's UPDATE holds the row (uncommitted): the timer still sees the old due row, and skips it.
    await updated.wait;
    expect(await timer(() => T + 5 * MIN).tick()).toMatchObject({ sent: 0, skipped: 1 });
    held.open();
    expect(await acking).toBe('acked');
    expect(await stateOf(c, id)).toMatchObject({ status: 'acknowledged', escalateAt: null, escalated: false });
    await timer(() => T + 60 * MIN).tick();
    expect(await outbox(c, id)).toEqual([]);
  });

  it('an ack waiting for a step in progress commits after it: the step is sent once and no timer is left', async () => {
    const c = await createCompany(app, 1);
    const actor = await member(c, 'engineer');
    const id = await insertIncident(c, { checkId: c.checkIds[0]! });
    const held = gate();
    const fired = gate();
    const e = escalator();
    const escalating = app.tenant(c.orgId, async ({ query }) => {
      const outcome = await e.fire({ query, orgId: c.orgId }, id, T + 5 * MIN);
      fired.open();
      await held.wait;
      return outcome;
    });
    await fired.wait;
    // The ack decides on the row as it was before the step (the step is not committed). Its conditional UPDATE then either waits for the
    // step's row lock or, once the step commits, matches no row (EngineConflict) and the ack retries on the new state. The test does not
    // tell the two apart; it proves the end state: both succeed, the step is kept and the ack lands after it, nothing is lost or doubled.
    const reading = gate();
    const seen: Incident[] = [];
    const acking = ack(c, id, actor, T + 5 * MIN + 1, {
      beforeUpdate: (read) => {
        seen.push(read);
        reading.open();
      },
    });
    await reading.wait;
    expect(seen[0]).toMatchObject({ status: 'triggered', escalationLevel: 0, escalated: false });
    held.open();
    expect(await escalating).toMatchObject({ kind: 'sent', index: 1 });
    expect(await acking).toBe('acked');
    expect(await stateOf(c, id)).toMatchObject({ status: 'acknowledged', escalated: true, level: 1, escalateAt: null });
    expect(await eventsOf(c, id)).toEqual(['escalated:1', 'notified:escalation:1', 'acked']);
    await timer(() => T + 60 * MIN).tick();
    expect(await outbox(c, id)).toHaveLength(1);
  });

  it('acks and timers at once: never an acknowledged incident with a timer, never a step twice', async () => {
    const c = await createCompany(app, 16);
    const actor = await member(c, 'engineer');
    const ids = [];
    for (const checkId of c.checkIds) ids.push(await insertIncident(c, { checkId }));
    const now = () => T + 5 * MIN;
    await Promise.all([timer(now).tick(), ...ids.map((id) => ack(c, id, actor, T + 5 * MIN)), timer(now).tick()]);
    await timer(() => T + 60 * MIN).tick();
    for (const id of ids) {
      expect(await stateOf(c, id)).toMatchObject({ status: 'acknowledged', escalateAt: null });
      expect((await outbox(c, id)).length).toBeLessThanOrEqual(1);
    }
  });
});

describe('a person escalates', () => {
  it('manual and timer at once: each index is sent once, the levels follow one another', async () => {
    const c = await createCompany(app, 8);
    const actor = await member(c, 'engineer');
    const ids = [];
    for (const checkId of c.checkIds) ids.push(await insertIncident(c, { checkId }));
    const e = escalator();
    await Promise.all([
      timer(() => T + 5 * MIN).tick(),
      ...ids.map((id) =>
        retryOnConflict(() => app.tenant(c.orgId, async ({ query }) => e.manual({ query, orgId: c.orgId }, id, actor, T + 5 * MIN))),
      ),
    ]);
    for (const id of ids) {
      const sent = (await outbox(c, id)).map((m) => m['index']);
      expect(new Set(sent).size).toBe(sent.length);
      expect(sent).toEqual(sent.length === 1 ? [1] : [1, 2]);
      expect(await stateOf(c, id)).toMatchObject({ level: sent.length });
    }
  });

  it('an acknowledged incident (Q-40) and a finished plan (Q-56 restart) are escalated by hand', async () => {
    const c = await createCompany(app, 2);
    const actor = await member(c, 'engineer');
    const acked = await insertIncident(c, { checkId: c.checkIds[0]!, status: 'acknowledged', escalateAt: null });
    const finished = await insertIncident(c, { checkId: c.checkIds[1]!, level: 2, escalateAt: null });
    const e = escalator();
    const manual = (id: string) => app.tenant(c.orgId, async ({ query }) => e.manual({ query, orgId: c.orgId }, id, actor, T + MIN));
    expect(await manual(acked)).toMatchObject({ kind: 'escalated', index: 1, restart: false });
    expect(await stateOf(c, acked)).toMatchObject({ status: 'acknowledged', level: 1, escalateAt: null });
    expect(await manual(finished)).toMatchObject({ kind: 'escalated', index: 3, restart: true });
    expect(await stateOf(c, finished)).toMatchObject({ level: 3, planBase: 3, escalateAt: T + 6 * MIN });
    expect((await eventsOf(c, finished)).filter((x) => x.startsWith('escalated'))).toEqual(['escalated:3']);
  });

  it('two presses with the level the person saw (expectLevel) escalate once; the other is already_applied', async () => {
    const c = await createCompany(app, 1);
    const actor = await member(c, 'engineer');
    const id = await insertIncident(c, { checkId: c.checkIds[0]! });
    const e = escalator();
    const press = () =>
      retryOnConflict(() => app.tenant(c.orgId, async ({ query }) => e.manual({ query, orgId: c.orgId }, id, actor, T + MIN, { expectLevel: 0 })));
    const outcomes = await Promise.all([press(), press()]);
    expect(outcomes.map((o) => o.kind).sort()).toEqual(['escalated', 'unchanged']);
    expect(outcomes.find((o) => o.kind === 'unchanged')).toEqual({ kind: 'unchanged', reason: 'already_applied' });
    expect(await stateOf(c, id)).toMatchObject({ level: 1 });
    expect((await outbox(c, id)).map((m) => m['index'])).toEqual([1]);
  });

  it('Q-85 (4): an incident nobody was told about gets the step only (interim), or step 0 and the step (the alternative)', async () => {
    const c = await createCompany(app, 2);
    const actor = await member(c, 'engineer');
    const neverTold = (checkId: string) => insertIncident(c, { checkId, lastStepAt: null, escalateAt: null, maintenance: true });
    const interim = await neverTold(c.checkIds[0]!);
    const alternative = await neverTold(c.checkIds[1]!);
    const manual = (id: string, params: EscalationParams) =>
      app.tenant(c.orgId, async ({ query }) => escalator(params).manual({ query, orgId: c.orgId }, id, actor, T + MIN));
    expect(await manual(interim, INTERIM_ESCALATION_PARAMS)).toMatchObject({ kind: 'escalated', firstNotice: false });
    expect((await outbox(c, interim)).map((m) => m['audience'])).toEqual(['escalation']);
    expect(await manual(alternative, { ...INTERIM_ESCALATION_PARAMS, manualNeverTold: 'first_notice_and_step' })).toMatchObject({
      kind: 'escalated',
      firstNotice: true,
    });
    expect((await outbox(c, alternative)).map((m) => `${String(m['reason'])}/${String(m['audience'])}`)).toEqual([
      'first_notice/step0',
      'escalation/escalation',
    ]);
  });
});

describe('the stored policy reaches the timer', () => {
  it('an opening snapshots the stored repeat_pause_min (Q-19), and the timer waits exactly that pause before the next cycle', async () => {
    const c = await createCompany(app, 1);
    const checkId = c.checkIds[0]!;
    const target = await member(c, 'engineer');
    const policyId = uuidv7();
    await app.tenant(c.orgId, async ({ query }) => {
      await query('INSERT INTO check_due (org_id, check_id, due_at) VALUES ($1, $2, $3)', [c.orgId, checkId, new Date(Date.now() + 3_600_000)]);
      await query("INSERT INTO escalation_policies (org_id, id, name, repeat_times, repeat_pause_min, version) VALUES ($1, $2, 'Night', 1, 7, 4)", [
        c.orgId,
        policyId,
      ]);
      await query('INSERT INTO policy_steps (org_id, id, policy_id, position, delay_min, targets) VALUES ($1, $2, $3, 0, 0, $4)', [
        c.orgId,
        uuidv7(),
        policyId,
        JSON.stringify([{ type: 'user', id: target }]),
      ]);
      await query('INSERT INTO policy_bindings (org_id, id, policy_id, service_id) VALUES ($1, $2, $3, $4)', [c.orgId, uuidv7(), policyId, c.serviceId]);
    });
    const slot0 = Math.floor((Date.now() - 3_600_000) / 30_000) * 30_000;
    const openedAt = slot0 + 31_000;
    const writer = new ResultWriter(app, { engine: new IncidentEngine({ logger: silentLogger }), now: () => openedAt });
    const fail = { outcome: 'fail' as const, latencyMs: 1, status: 503, error: 'HTTP 503', payload: null };
    for (const n of [0, 1]) {
      for (const location of ['fra', 'hel'] as const) {
        const slotAt = slot0 + n * 30_000;
        const job: RunJob = {
          v: 1,
          key: runKey(c.orgId, checkId, c.envId, location, slotAt),
          orgId: c.orgId,
          checkId,
          envId: c.envId,
          location,
          kind: 'http',
          slotAt,
          expiresAt: slotAt + 30_000,
          timeoutMs: 2_000,
        };
        await writer.write(job, fail, new Date(slotAt + 100));
      }
    }
    const [row] = await q(c, 'SELECT id, escalate_at, escalation_policy_snapshot FROM incidents');
    const id = String(row?.['id']);
    expect(readSnapshot(row?.['escalation_policy_snapshot'])).toMatchObject({ policyId, version: 4, repeatTimes: 1, repeatPauseMin: 7 });
    expect((row?.['escalate_at'] as Date).getTime()).toBe(openedAt + 7 * MIN);
    await timer(() => openedAt + 7 * MIN - 1).tick();
    expect((await outbox(c, id)).map((m) => m['reason'])).toEqual(['opened']);
    await timer(() => openedAt + 7 * MIN).tick();
    expect((await outbox(c, id)).map((m) => [m['reason'], m['index']])).toEqual([
      ['opened', undefined],
      ['escalation', 1],
    ]);
    expect(await stateOf(c, id)).toMatchObject({ level: 1, escalateAt: null });
    // The second cycle pages the same level: the resolver finds the target of level 1 again.
    const resolved = await app.tenant(c.orgId, async ({ query }) =>
      new OnCallResolver().resolve({ query, orgId: c.orgId }, { incidentId: id, audience: 'escalation', index: 1 }, openedAt + 7 * MIN),
    );
    expect(resolved).toMatchObject({ kind: 'people', recipients: [{ type: 'user', userId: target, via: null }] });
  });
});

describe('on-call resolver against the stored schedules', () => {
  it('pages the person on call; nobody on call pages the owners and the admins who may see the environment (Q-40)', async () => {
    const c = await createCompany(app, 2);
    const owner = await member(c, 'owner');
    const wide = await member(c, 'admin');
    const here = await member(c, 'admin', [c.envId]);
    await member(c, 'admin', [c.disabledEnvId]);
    await member(c, 'engineer');
    const onCall = await member(c, 'engineer');
    const leaving = await member(c, 'engineer');
    const [first, second] = [uuidv7(), uuidv7()];
    await app.tenant(c.orgId, async ({ query }) => {
      for (const [scheduleId, members] of [
        [first, [onCall]],
        [second, [leaving]],
      ] as const) {
        await query(
          `INSERT INTO schedules (org_id, id, name, timezone, handoff_dow, handoff_time, anchor_date, same_person_both_layers)
           VALUES ($1, $2, 'Primary', 'Europe/Berlin', 1, '10:00', '2026-11-30', false)`,
          [c.orgId, scheduleId],
        );
        await query(
          `INSERT INTO schedule_layers (org_id, id, schedule_id, kind, rotation_days, members, offset_days, restrictions)
           VALUES ($1, $2, $3, 'primary', 7, $4, 0, $5)`,
          [c.orgId, uuidv7(), scheduleId, members, JSON.stringify([{ type: 'critical_only', from: '00:00', to: '00:01' }])],
        );
      }
      // The only member of the second schedule leaves the company.
      await query('DELETE FROM memberships WHERE org_id = $1 AND user_id = $2', [c.orgId, leaving]);
    });
    const snapshot = copy([[{ type: 'schedule', scheduleId: first, layer: 'primary' }], [{ type: 'schedule', scheduleId: second, layer: 'primary' }]]);
    const id = await insertIncident(c, { checkId: c.checkIds[0]!, snapshot });
    const resolve = (audience: 'step0' | 'escalation', index?: number) =>
      app.tenant(c.orgId, async ({ query }) =>
        new OnCallResolver().resolve({ query, orgId: c.orgId }, { incidentId: id, audience, ...(index === undefined ? {} : { index }) }, Date.now()),
      );
    expect(await resolve('step0')).toEqual({
      kind: 'people',
      index: 0,
      recipients: [{ type: 'user', userId: onCall, via: { scheduleId: first, layer: 'primary' }, muted: false }],
      warnings: [],
      departed: [],
    });
    // T-263: a calendar vacation of the one on call, from its first instant to its exclusive end: the admins are paged meanwhile.
    const start = Date.now();
    await app.tenant(c.orgId, ({ query }) =>
      query('INSERT INTO oncall_vacations (org_id, id, user_id, starts_at, ends_at) VALUES ($1, $2, $3, $4, $5)', [c.orgId, uuidv7(), onCall, new Date(start), new Date(start + 60_000)]),
    );
    const at = (time: number) =>
      app.tenant(c.orgId, ({ query }) => new OnCallResolver().resolve({ query, orgId: c.orgId }, { incidentId: id, audience: 'step0' }, time));
    const userIds = (r: Awaited<ReturnType<typeof at>>): unknown[] =>
      r.kind === 'people' ? r.recipients.map((p) => (p.type === 'user' ? [p.userId, p.fallback?.reason ?? null] : [p.type])) : [r.kind];
    for (const time of [start, start + 59_999]) expect(userIds(await at(time))[0]).toEqual([owner, 'all_on_vacation']);
    expect(userIds(await at(start + 60_000))).toEqual([[onCall, null]]);
    expect(userIds(await at(start - 1))).toEqual([[onCall, null]]);
    await app.tenant(c.orgId, ({ query }) => query('DELETE FROM oncall_vacations WHERE org_id = $1', [c.orgId]));
    const nobody = await resolve('escalation', 1);
    expect(nobody).toMatchObject({ kind: 'people', index: 1 });
    const paged = nobody.kind === 'people' ? nobody.recipients : [];
    expect(paged.map((r) => (r.type === 'user' ? [r.userId, r.fallback?.to, r.fallback?.reason] : [r.type]))).toEqual([
      [owner, 'admins', 'all_on_vacation'],
      ...[wide, here].sort().map((u) => [u, 'admins', 'all_on_vacation']),
    ]);
  });

  it('a direct user who left the company is taken out before resolving: a step of only such users pages the admins', async () => {
    const c = await createCompany(app, 1);
    const owner = await member(c, 'owner');
    const stays = await member(c, 'engineer');
    const leaves = await member(c, 'engineer');
    await q(c, 'DELETE FROM memberships WHERE org_id = $1 AND user_id = $2', [c.orgId, leaves]);
    const snapshot = copy([[{ type: 'user', userId: stays }], [{ type: 'user', userId: leaves }, { type: 'user', userId: stays }], [{ type: 'user', userId: leaves }]]);
    const id = await insertIncident(c, { checkId: c.checkIds[0]!, snapshot });
    const resolve = (index: number) =>
      app.tenant(c.orgId, async ({ query }) => new OnCallResolver().resolve({ query, orgId: c.orgId }, { incidentId: id, audience: 'escalation', index }, Date.now()));
    expect(await resolve(1)).toEqual({
      kind: 'people',
      index: 1,
      recipients: [{ type: 'user', userId: stays, via: null, muted: false }],
      warnings: [],
      departed: [leaves],
    });
    expect(await resolve(2)).toEqual({
      kind: 'people',
      index: 2,
      recipients: [{ type: 'user', userId: owner, via: null, muted: false, fallback: { to: 'admins', reason: 'all_on_vacation' } }],
      warnings: [],
      departed: [leaves],
    });
  });
});

// ---- a broken copy of the policy pages the admins through the real notifier ----

const notifierPolicy: NotifierPolicy = {
  routing: { kind: 'union' },
  shiftAndQuiet: { onlyOnShiftMutesCritical: false, onlyOnShiftMutesDirectlyNamed: false, quietHoursAction: 'postpone', postponedSteps: 'spread' },
  withoutRule: 'all_verified_contacts',
  recoveryPeople: 'current_step',
};

/** A member with one verified email contact (a user writes his own contacts: scope of the user). */
async function memberWithEmail(c: Company, role: string): Promise<{ userId: string; address: string }> {
  const userId = await member(c, role);
  const address = `${role}-${userId}@example.test`;
  await app.tenant(c.orgId, { userId }, async ({ query }) => {
    await query("INSERT INTO user_contacts (user_id, id, type, value, verified_at) VALUES ($1, $2, 'email', $3, now())", [userId, uuidv7(), address]);
  });
  return { userId, address };
}

describe('escalation and the notifier', () => {
  it('a broken copy of the policy pages every admin of the environment once: escalation -> outbox -> fan-out -> one mail per admin', async () => {
    const c = await createCompany(app, 1);
    const owner = await memberWithEmail(c, 'owner');
    const admin = await memberWithEmail(c, 'admin');
    await memberWithEmail(c, 'engineer'); // not an admin: gets nothing
    const id = await insertIncident(c, { checkId: c.checkIds[0]!, snapshot: copy(userTargets(users(3)), { repeatTimes: -1 }) });
    // Rows of earlier tests of the slot are final, the queue is empty: only this test's page is in the notifier's way. Expiring every
    // pending row of the slot (and purging the queue) is safe only because integration files run one after another
    // (fileParallelism: false) and a slot belongs to one run; with two runs in one slot it would expire another run's rows.
    await system.system(async ({ query }) => query("UPDATE outbox SET status = 'expired' WHERE status = 'pending'"));
    await withAmqp(async (model) => {
      const channel = await model.createChannel();
      await assertNotifierTopology(channel);
      await channel.purgeQueue(DELIVER_QUEUE);
      await channel.close();
    });

    // two sweeps, two timers (a restart): the admins are paged once
    await timer(() => T + 5 * MIN).tick();
    await timer(() => T + 6 * MIN).tick();
    const parents = await q(c, "SELECT id, payload FROM outbox WHERE kind = 'notify' AND payload->>'incidentId' = $1 ORDER BY id", [id]);
    expect(parents).toHaveLength(1);
    // the writer's row is one the reader accepts (the same schema)
    expect(readMessage('notify', parents[0]?.['payload'])).toEqual({
      kind: 'incident',
      payload: { v: 1, source: 'incident', incidentId: id, envId: c.envId, severity: 'critical', reason: 'escalation_invalid', audience: 'admins' },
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
    const b = broker('escalation-it-notifier');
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
    try {
      const rows = async () => q(c, "SELECT status, payload FROM outbox WHERE org_id = $1 AND (payload->>'source' = 'delivery' OR id = $2)", [c.orgId, parents[0]?.['id']]);
      await waitFor(async () => {
        const all = await rows();
        return all.length === 3 && all.every((row) => row['status'] === 'sent');
      }, 20_000, 'the page and its two mails to be sent');
      expect(sent.map((m) => m.to).sort()).toEqual([admin.address, owner.address].sort());
      expect(new Set(sent.map((m) => m.messageId)).size).toBe(2);
      expect(JSON.stringify(logger.lines)).not.toMatch(/example\.test/);
    } finally {
      await relay.stop();
      await consumer.stop(2_000);
      await b.close();
    }
  });
});

// ---- T-268: a snooze mutes the repeats to one person; the escalation goes on (BUSINESS_LOGIC 4); T-385 (Q-40): non-critical only ----

describe('escalation and a snooze', () => {
  /** The timer's step of `id`, then its outbox row fanned out by the real fan-out (no broker): the people of the children. */
  async function stepAndFanout(c: Company, id: string): Promise<string[]> {
    await timer(() => T + 5 * MIN).tick();
    const [parent] = await q(c, "SELECT id, payload, created_at FROM outbox WHERE kind = 'notify' AND payload->>'incidentId' = $1 AND payload->>'audience' = 'escalation'", [id]);
    const message = readMessage('notify', parent?.['payload']);
    const created = parent?.['created_at'];
    if (message === null || message.kind !== 'incident' || !(created instanceof Date)) throw new Error('the timer wrote an escalation row');
    const handler = new FanoutHandler({ app, logger: memoryLogger(), policy: notifierPolicy, senders: new Set(['email']), statusAuto: null });
    const taken = { orgId: c.orgId, id: String(parent?.['id']), kind: 'notify', message, attempts: 0, maxAttempts: 5, createdAtMs: created.getTime(), dueAtMs: null, nowMs: Date.now() };
    expect(await handler.handle(taken)).toEqual({ kind: 'sent' });
    const children = await q(c, "SELECT payload FROM outbox WHERE payload->>'source' = 'delivery' AND payload->>'parent' = $1", [taken.id]);
    return children.map((row) => String((row['payload'] as { target: { userId?: string } }).target.userId)).sort();
  }

  it('a warning incident: the next step names the snoozed person again, he is skipped, the other person is paged, the level moves on', async () => {
    const c = await createCompany(app, 1);
    const a = await memberWithEmail(c, 'engineer');
    const b = await memberWithEmail(c, 'engineer');
    const id = await insertIncident(c, {
      checkId: c.checkIds[0]!,
      severity: 'warning',
      snapshot: copy([[{ type: 'user', userId: a.userId }], [{ type: 'user', userId: a.userId }, { type: 'user', userId: b.userId }]]),
    });
    await q(c, "INSERT INTO incident_snoozes (org_id, incident_id, user_id, until) VALUES ($1, $2, $3, now() + interval '30 minutes')", [c.orgId, id, a.userId]);
    expect(await stepAndFanout(c, id)).toEqual([b.userId]);
    expect((await stateOf(c, id)).level).toBe(1);
  });

  it('T-385 (Q-40): a critical incident pages the snoozed person on the next step too; the level moves on', async () => {
    const c = await createCompany(app, 1);
    const a = await memberWithEmail(c, 'engineer');
    const b = await memberWithEmail(c, 'engineer');
    const id = await insertIncident(c, {
      checkId: c.checkIds[0]!,
      severity: 'critical',
      snapshot: copy([[{ type: 'user', userId: a.userId }], [{ type: 'user', userId: a.userId }, { type: 'user', userId: b.userId }]]),
    });
    await q(c, "INSERT INTO incident_snoozes (org_id, incident_id, user_id, until) VALUES ($1, $2, $3, now() + interval '30 minutes')", [c.orgId, id, a.userId]);
    expect(await stepAndFanout(c, id)).toEqual([a.userId, b.userId].sort());
    expect((await stateOf(c, id)).level).toBe(1);
  });

  it('control: a snooze that has ended mutes nothing (a warning incident, the severity a snooze mutes)', async () => {
    const c = await createCompany(app, 1);
    const a = await memberWithEmail(c, 'engineer');
    const b = await memberWithEmail(c, 'engineer');
    const id = await insertIncident(c, {
      checkId: c.checkIds[0]!,
      severity: 'warning',
      snapshot: copy([[{ type: 'user', userId: a.userId }], [{ type: 'user', userId: a.userId }, { type: 'user', userId: b.userId }]]),
    });
    await q(c, "INSERT INTO incident_snoozes (org_id, incident_id, user_id, until) VALUES ($1, $2, $3, now() - interval '1 minute')", [c.orgId, id, a.userId]);
    expect(await stepAndFanout(c, id)).toEqual([a.userId, b.userId].sort());
  });
});

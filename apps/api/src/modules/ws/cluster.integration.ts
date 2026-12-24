// Two API instances over the real RabbitMQ of the stand and the real database of the slot (T-188): the vhost slot_<slot> of the first
// slot database (DOZOR_IT_DATABASES, e.g. dozor_t188 -> slot_t188, made by `sh infra/dev/db.sh create t188`). Memberships are rows of
// the slot; sessions are a stub (T-030 brings them), shared by both instances like the database is.
//   DOZOR_IT_DATABASES=dozor_t188,dozor_t188b pnpm --filter @dozor/api exec vitest run --config test/vitest.integration.config.ts src/modules/ws
import 'reflect-metadata';
import { type INestApplication, Injectable, Module } from '@nestjs/common';
import { connect } from 'amqplib';
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import type { WsServerEvent } from '@dozor/contracts/ws';
import { parseKeyring } from '@dozor/crypto/keyring';
import { uuidv7 } from '@dozor/database/client';
import { addMember, appDatabase, type Company, createCompany, createPerson, KEY, type Person } from '../../../test/support.ts';
import { MAIN } from '../../../test/slots.ts';
import type { AuthRequest, Authenticator, Principal } from '../../app/auth.ts';
import { createApi } from '../../app/bootstrap.ts';
import { ApiError } from '../../app/errors.ts';
import { createLogger } from '../../app/logger.ts';
import type { ApiDatabase } from '../../app/tokens.ts';
import { ALERTED_ACCESS_PARAMS, wasAlerted } from '../incidents/access.ts';
import { type CommitHook, defineWsModule, REALTIME, REALTIME_RELAY, type Realtime, type RelayLifecycle } from './module.ts';
import { DatabasePagedLookup, pageDueBy, pairKey } from './paged.ts';
import { CLOSE, DEFAULT_OPTIONS } from './protocol.ts';
import { REALTIME_EXCHANGE, type RealtimeRelay } from './relay.ts';
import { pause, type RawSocket, rawSocket, until } from './testing.ts';

const SLOT = MAIN.replace(/^dozor_/, '');
/** Development password of the slot user (infra/dev/db.sh): it exists on the local stand only. */
const AMQP_URL = `amqp://slot_${SLOT}:dev-only-rabbit-${SLOT}@127.0.0.1:56729/slot_${SLOT}`;

const ENDED = new Set<string>();

/** Cookie `dz_session=<userId>`; a person in ENDED has no valid session any more, on every instance. */
@Injectable()
class StubSession implements Authenticator {
  readonly kind = 'session' as const;
  authenticate(request: AuthRequest): Promise<Principal | null> {
    const userId = request.cookie('dz_session');
    if (userId === undefined) return Promise.resolve(null);
    if (ENDED.has(userId)) return Promise.reject(new ApiError('unauthenticated', 'not signed in'));
    return Promise.resolve({ kind: 'user', userId, via: 'session', sessionId: null, source: 'web' });
  }
}
@Module({ providers: [StubSession], exports: [StubSession] })
class StubAuthModule {}

interface Instance {
  readonly app: INestApplication;
  readonly url: string;
  readonly realtime: Realtime;
  readonly relay: RealtimeRelay;
  readonly database: ApiDatabase;
}

async function instance(): Promise<Instance> {
  const database = appDatabase();
  const app = await createApi({
    database,
    keyring: parseKeyring(KEY),
    logger: createLogger(() => undefined),
    modules: [
      { name: 'ws', module: defineWsModule(DEFAULT_OPTIONS, { url: AMQP_URL }) },
      { name: 'stub-auth', module: StubAuthModule, authenticators: [StubSession] },
    ],
    limits: { address: { limit: 10_000, windowMs: 60_000 }, caller: { limit: 10_000, windowMs: 60_000 } },
  });
  await app.listen(0, '127.0.0.1');
  const http = (await app.getUrl()).replace('[::1]', '127.0.0.1').replace('localhost', '127.0.0.1');
  const { relay } = app.get<RelayLifecycle>(REALTIME_RELAY, { strict: false });
  if (relay === null) throw new Error('the instance has no relay');
  await until(() => relay.connected, 15_000);
  return { app, url: `${http.replace(/^http/, 'ws')}/ws`, realtime: app.get<Realtime>(REALTIME, { strict: false }), relay, database };
}

let a: Instance;
let b: Instance;
let seed: ApiDatabase;
let owner: Person;
let member: Person;
let limited: Person;
let company: Company;
let stagingId: string;
const sockets: RawSocket[] = [];

beforeAll(async () => {
  seed = appDatabase();
  owner = await createPerson(seed);
  member = await createPerson(seed);
  limited = await createPerson(seed);
  company = await createCompany(seed, owner);
  stagingId = await seed.tenant(company.orgId, async ({ models, transaction }) => {
    const row = await models.Environment.create({ orgId: company.orgId, name: 'Staging', key: 'staging', oncallEnabled: false }, { transaction });
    return row.id;
  });
  await addMember(seed, company, member, 'engineer');
  await addMember(seed, company, limited, 'viewer', [stagingId]);
  a = await instance();
  b = await instance();
});
afterEach(() => {
  for (const socket of sockets.splice(0)) socket.ws.close(1000);
  ENDED.clear();
});
afterAll(async () => {
  await a.app.close();
  await b.app.close();
  await a.database.close();
  await b.database.close();
  await seed.close();
});

const PROBE = 999;
const incident = (envId: string | null, number: number): WsServerEvent => ({
  type: 'incident.opened',
  org_id: company.orgId,
  env_id: envId,
  at: new Date().toISOString(),
  data: { incident_id: owner.userId, number, status: 'triggered', severity: 'critical' },
});
const numbers = (socket: RawSocket): number[] =>
  (socket.got as { data: { number?: number } }[]).map((event) => event.data.number ?? -1).filter((n) => n !== PROBE);

async function publish(on: Instance, event: WsServerEvent): Promise<void> {
  await on.realtime.withCommit((stage) =>
    on.database.tenant(event.org_id, (scope) => {
      on.realtime.publish(stage, scope, event);
      return Promise.resolve();
    }),
  );
}
const commit = (on: Instance, work: (stage: CommitHook) => void): Promise<void> =>
  on.realtime.withCommit((stage) => {
    work(stage);
    return Promise.resolve();
  });

async function subscribed(on: Instance, person: Person, envIds: readonly string[], probeEnv: string): Promise<RawSocket> {
  const socket = rawSocket(on.url, { cookie: `dz_session=${person.userId}`, origin: new URL(on.url.replace(/^ws/, 'http')).origin });
  sockets.push(socket);
  await socket.opened;
  socket.ws.send(JSON.stringify({ type: 'subscribe', org_id: company.orgId, env_ids: envIds }));
  await until(() => {
    void publish(a, incident(probeEnv, PROBE));
    return socket.got.length > 0;
  }, 10_000);
  return socket;
}

describe('two API instances over the RabbitMQ of the stand', () => {
  it('an event committed through A reaches B, and each instance delivers it once', async () => {
    const onA = await subscribed(a, owner, [company.envId], company.envId);
    const onB = await subscribed(b, owner, [company.envId], company.envId);
    const echoes = a.relay.echoesSkipped;
    await publish(a, incident(company.envId, 1));
    await until(() => numbers(onA).length > 0 && numbers(onB).length > 0);
    await pause(300); // a duplicate would arrive by now
    expect(numbers(onA)).toEqual([1]);
    expect(numbers(onB)).toEqual([1]);
    expect(a.relay.echoesSkipped).toBeGreaterThan(echoes);
  });

  it('a logout on A closes the sockets of the person on B with 4401 within seconds', async () => {
    const onB = await subscribed(b, member, [company.envId], company.envId);
    const started = Date.now();
    ENDED.add(member.userId);
    await commit(a, (stage) => a.realtime.sessionEnded(stage, member.userId));
    expect(await onB.closed).toBe(CLOSE.unauthenticated);
    expect(Date.now() - started).toBeLessThan(5_000);
  });

  it('a membership removed through A closes the socket on B with 4403', async () => {
    const onB = await subscribed(b, member, [company.envId], company.envId);
    await a.database.tenant(company.orgId, async ({ models, transaction }) => {
      await models.Membership.destroy({ where: { userId: member.userId }, transaction });
    });
    const started = Date.now();
    await commit(a, (stage) => a.realtime.accessChanged(stage, company.orgId, member.userId));
    expect(await onB.closed).toBe(CLOSE.forbidden);
    expect(Date.now() - started).toBeLessThan(5_000);
  });

  it('a forged access message on the exchange only makes B read the database again: the scope of the member stays as stored', async () => {
    const onB = await subscribed(b, limited, [company.envId, stagingId], stagingId);
    const model = await connect(AMQP_URL);
    try {
      const channel = await model.createConfirmChannel();
      channel.publish(REALTIME_EXCHANGE, `access.${company.orgId}`, Buffer.from(JSON.stringify({ kind: 'access', org_id: company.orgId, user_id: limited.userId })));
      channel.publish(REALTIME_EXCHANGE, 'session', Buffer.from('{garbage'));
      await channel.waitForConfirms();
    } finally {
      await model.close();
    }
    await pause(300);
    await publish(a, incident(company.envId, 1));
    await publish(a, incident(stagingId, 2));
    await until(() => numbers(onB).includes(2));
    await pause(300);
    expect(numbers(onB)).toEqual([2]);
    expect(onB.isClosed()).toBe(false);
  });
});

describe('the person paged about an incident gets its live events outside their environments (T-478, the rule of T-471)', () => {
  const MIN = 60_000;
  let devToo: Person;
  let incidentId: string;
  let laterId: string;
  const q = (sql: string, values: unknown[] = []) => seed.tenant(company.orgId, async ({ query }) => query(sql, values));

  /** A production incident, as incidents.integration.ts writes one (no service). */
  async function productionIncident(): Promise<string> {
    const id = uuidv7();
    const snapshot = { policyId: 'p-it', version: 1, repeatTimes: 0, repeatPauseMin: 15, levels: [{ delayMin: 5, targets: [{ type: 'user', userId: uuidv7() }] }] };
    await q(
      `INSERT INTO incidents (org_id, id, number, kind, env_id, root_check_id, root_service_id, severity, status, title, started_at,
         escalate_at, last_step_at, last_notified_at, escalation_level, escalation_policy_snapshot, opened_round_at, resolved_at)
       VALUES ($1, $2, (SELECT coalesce(max(number), 0) + 1 FROM incidents WHERE org_id = $1), 'check', $3, $4, NULL, 'critical', 'triggered',
         'gateway', $5, NULL, $5, $5, 0, $6::jsonb, $5, NULL)`,
      [company.orgId, id, company.envId, uuidv7(), new Date(Date.now() - 10 * MIN), JSON.stringify(snapshot)],
    );
    return id;
  }

  /** A page as the notifier's fan-out records it (apps/worker notifier/core pages.ts): the outbox row of the message, then the page. */
  async function page(incident: string, person: Person, at: Date): Promise<void> {
    const [message] = await q("INSERT INTO outbox (org_id, kind, payload) VALUES ($1, 'notify', $2::jsonb) RETURNING id", [
      company.orgId,
      JSON.stringify({ v: 1, source: 'incident', incidentId: incident, reason: 'escalation', audience: 'escalation', index: 1 }),
    ]);
    await q('INSERT INTO incident_pages (org_id, message_id, user_id, incident_id, at) VALUES ($1, $2, $3, $4, $5)', [company.orgId, message?.['id'], person.userId, incident, at]);
  }

  const about = (incident: string, number: number): WsServerEvent => ({
    type: 'incident.acked',
    org_id: company.orgId,
    env_id: company.envId,
    at: new Date().toISOString(),
    data: { incident_id: incident, number, status: 'acknowledged', severity: 'critical' },
  });

  beforeAll(async () => {
    devToo = await createPerson(seed);
    await addMember(seed, company, devToo, 'viewer', [stagingId]);
    incidentId = await productionIncident();
    laterId = await productionIncident();
    await page(incidentId, limited, new Date(Date.now() - MIN));
    // Quiet hours moved this page later: it has not rung yet.
    await page(laterId, limited, new Date(Date.now() + 60 * MIN));
  });

  it('the paged limited member receives the events of the incident on both instances; another limited member does not; full members unchanged', async () => {
    const pagedOnA = await subscribed(a, limited, [company.envId, stagingId], stagingId);
    const pagedOnB = await subscribed(b, limited, [company.envId, stagingId], stagingId);
    const devTooOnB = await subscribed(b, devToo, [company.envId, stagingId], stagingId);
    // The owner (the engineer `member` was removed by a test above).
    const fullOnB = await subscribed(b, owner, [company.envId, stagingId], stagingId);
    // Wait for a later event on the other socket too, so its earlier negative assertions need no fixed delay.
    const otherId = await productionIncident();
    await page(otherId, devToo, new Date(Date.now() - MIN));
    await publish(a, about(incidentId, 1));
    await publish(a, about(laterId, 2));
    await publish(a, about(incidentId, 3));
    await publish(a, about(otherId, 4));
    await until(() => numbers(pagedOnA).includes(3) && numbers(pagedOnB).includes(3) && numbers(devTooOnB).includes(4) && numbers(fullOnB).includes(4), 10_000);
    expect(numbers(pagedOnA)).toEqual([1, 3]);
    expect(numbers(pagedOnB)).toEqual([1, 3]);
    expect(numbers(devTooOnB)).toEqual([4]);
    expect(numbers(fullOnB)).toEqual([1, 2, 3, 4]);
  });

  it('the statement of the batch answers as wasAlerted of the incidents module does, pair by pair', async () => {
    const lookup = new DatabasePagedLookup(seed);
    const now = Date.now();
    const dueBy = pageDueBy(ALERTED_ACCESS_PARAMS, now);
    const found = await lookup.paged(company.orgId, [incidentId, laterId], [limited.userId, devToo.userId, owner.userId], dueBy);
    const query = (sql: string, values?: readonly unknown[]) => seed.tenant(company.orgId, (scope) => scope.query(sql, values));
    for (const incident of [incidentId, laterId]) {
      for (const person of [limited, devToo, owner]) {
        const alerted = await wasAlerted(query, company.orgId, incident, { userId: person.userId, dueBy });
        expect([incident, person.userId, found.has(pairKey(incident, person.userId))]).toEqual([incident, person.userId, alerted]);
      }
    }
    expect([...found]).toEqual([pairKey(incidentId, limited.userId)]);
    expect(await lookup.paged(company.orgId, [laterId], [limited.userId], null)).toEqual(new Set([pairKey(laterId, limited.userId)]));
  });
});

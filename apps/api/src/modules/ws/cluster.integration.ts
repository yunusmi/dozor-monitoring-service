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
import { addMember, appDatabase, type Company, createCompany, createPerson, KEY, type Person } from '../../../test/support.ts';
import { MAIN } from '../../../test/slots.ts';
import type { AuthRequest, Authenticator, Principal } from '../../app/auth.ts';
import { createApi } from '../../app/bootstrap.ts';
import { ApiError } from '../../app/errors.ts';
import { createLogger } from '../../app/logger.ts';
import type { ApiDatabase } from '../../app/tokens.ts';
import { type CommitHook, defineWsModule, REALTIME, REALTIME_RELAY, type Realtime, type RelayLifecycle } from './module.ts';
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

// T-167: X5 through the real client against the contract (features/services/wire.test-utils.ts), and the fake receiver against the
// API it stands in for (heartbeat.controller.ts, authenticator.ts: {ok:true}, one 404 for everything else, POST only).
import { endpoints as checkEndpoints } from '@dozor/contracts/checks';
import { ErrorResponse } from '@dozor/contracts/common';
import { HeartbeatAck, endpoints as heartbeatEndpoints } from '@dozor/contracts/heartbeat';
import { endpoints as serviceEndpoints } from '@dozor/contracts/services';
import { afterEach, describe, expect, it } from 'vitest';
import { ApiError } from '../../app/public';
import { contractServer, type ContractServer, type WireCall, type WireReply } from '../services/wire.test-utils';
import { CHECK_ID, createFakeHeartbeatSource, SAMPLE_TOKEN, SERVICE_ID } from './fake';
import { createHttpHeartbeatSource } from './source';

const PROD = '00000000-0000-4000-8000-0000000000e1';
const AT = '2026-11-01T10:00:00.000Z';
const TOKEN = 'k3f9a2c1SECRETtoken';
const heartbeat = { id: CHECK_ID, service_id: SERVICE_ID, kind: 'heartbeat', config: { cron: '0 2 * * *', tz: 'Europe/Moscow', grace_min: 15 }, severity: 'critical', env_ids: null, created_at: AT, updated_at: AT };

let server: ContractServer | null = null;
function open(answer: (call: WireCall) => WireReply) {
  server = contractServer([...serviceEndpoints, ...checkEndpoints, ...heartbeatEndpoints], ErrorResponse, answer);
  return { source: createHttpHeartbeatSource(server.api), calls: server.calls };
}
afterEach(() => {
  expect(server?.problems ?? []).toEqual([]);
  server = null;
});
const signal = () => new AbortController().signal;

describe('X5 speaks the contract', () => {
  it('reads the service, its heartbeat checks, the runs and the audited ping path; saves the schedule with PATCH', async () => {
    const { source, calls } = open((call) => {
      if (call.endpoint === 'services.get') return { body: { id: SERVICE_ID, name: 'billing-nightly', type: 'cron', owner_team: null, managed_by: null, envs: [{ env_id: PROD, base_url: null, enabled: true }], deps: [], created_at: AT } };
      if (call.endpoint === 'checks.list') return { body: [heartbeat] };
      if (call.endpoint === 'checks.results') return { body: { step: null, next_cursor: null, points: [{ time: AT, env_id: PROD, location: 'heartbeat', ok: true, outcome: 'ok', latency_ms: 4200, status: null, error: null }] } };
      if (call.endpoint === 'checks.heartbeatUrl') return { body: { token: TOKEN, path: `/api/v1/heartbeat/${TOKEN}` } };
      return { body: { ...heartbeat, config: { cron: '0 3 * * *', tz: 'UTC', grace_min: 5 } } };
    });
    const page = await source.load(SERVICE_ID, signal());
    expect(page).toMatchObject({ serviceName: 'billing-nightly', serviceEnvIds: [PROD], managedBy: null, checks:[{ id: CHECK_ID, cron: '0 2 * * *', graceMin: 15 }] });
    expect(await source.runs(CHECK_ID, signal())).toEqual([{ time: AT, ok: true, durationMs: 4200, error: null }]);
    expect(await source.revealPath(CHECK_ID)).toBe(`/api/v1/heartbeat/${TOKEN}`);
    expect(await source.updateSchedule(CHECK_ID, { cron: '0 3 * * *', tz: 'UTC', graceMin: 5 })).toMatchObject({ cron: '0 3 * * *', tz: 'UTC', graceMin: 5 });
    expect(calls.map((c) => [c.endpoint, c.query, c.body])).toEqual([
      ['services.get', {}, undefined],
      ['checks.list', {}, undefined],
      ['checks.results', { limit: '20' }, undefined],
      ['checks.heartbeatUrl', {}, undefined],
      ['checks.update', {}, { kind: 'heartbeat', config: { cron: '0 3 * * *', tz: 'UTC', grace_min: 5 } }],
    ]);
  });

  it('the page carries managed_by of the service: a Terraform service marks its checks (T-418)', async () => {
    const { source } = open((call) => {
      if (call.endpoint === 'services.get') return { body: { id: SERVICE_ID, name: 'billing-nightly', type: 'cron', owner_team: null, managed_by: 'terraform', envs: [], deps: [], created_at: AT } };
      return { body: [heartbeat] };
    });
    expect((await source.load(SERVICE_ID, signal())).managedBy).toBe('terraform');
  });

  it('a check that is not a heartbeat, or that the caller may not change, has no ping path: 404', async () => {
    const { source } = open(() => ({ status: 404, error: { code: 'not_found', message: 'not a heartbeat check' } }));
    await expect(source.revealPath(CHECK_ID)).rejects.toMatchObject({ code: 'not_found', status: 404 });
  });
});

describe('the fake receiver behaves as the API', () => {
  const path = (token: string, tail = '') => `/api/v1/heartbeat/${token}${tail}`;

  it('the token belongs to the check and is the one the reveal shows', async () => {
    const own = createFakeHeartbeatSource({ token: 'own_token-1' });
    expect(await own.revealPath(CHECK_ID)).toBe(path('own_token-1'));
    expect(await createFakeHeartbeatSource().revealPath(CHECK_ID)).toBe(path(SAMPLE_TOKEN));
    await expect(own.receive('POST', path(SAMPLE_TOKEN))).rejects.toMatchObject({ code: 'not_found', status: 404 });
    expect(HeartbeatAck.safeParse(await own.receive('POST', path('own_token-1'))).success).toBe(true);
  });

  it('a reveal of an unknown or a non-heartbeat check is 404', async () => {
    const fake = createFakeHeartbeatSource();
    await expect(fake.revealPath('00000000-0000-4000-8000-000000000c99')).rejects.toMatchObject({ code: 'not_found', status: 404 });
    // the service has no heartbeat check at all
    await expect(createFakeHeartbeatSource({ checks: 'none' }).revealPath(CHECK_ID)).rejects.toMatchObject({ code: 'not_found', status: 404 });
  });

  it('{ok:true} for every signal of a working token; the signals become runs', async () => {
    const fake = createFakeHeartbeatSource({ runs: [] });
    const t0 = Date.parse('2026-12-01T02:00:00.000Z');
    expect(await fake.receive('POST', path(SAMPLE_TOKEN), t0)).toEqual({ ok: true });
    expect(await fake.receive('post', path(SAMPLE_TOKEN, '/start'), t0 + 1000)).toEqual({ ok: true });
    expect(await fake.receive('POST', path(SAMPLE_TOKEN, '/finish'), t0 + 5000)).toEqual({ ok: true });
    expect(await fake.receive('POST', path(SAMPLE_TOKEN, '/fail'), t0 + 9000)).toEqual({ ok: true });
    expect(await fake.runs(CHECK_ID, new AbortController().signal)).toEqual([
      { time: '2026-12-01T02:00:09.000Z', ok: false, durationMs: null, error: 'fail' },
      { time: '2026-12-01T02:00:05.000Z', ok: true, durationMs: 4000, error: null },
      { time: '2026-12-01T02:00:00.000Z', ok: true, durationMs: null, error: null },
    ]);
  });

  it('everything else is one and the same 404: another method, path, signal, an unknown or a malformed token', async () => {
    const fake = createFakeHeartbeatSource({ runs: [] });
    const refusals: (readonly [string, string])[] = [
      ['GET', path(SAMPLE_TOKEN)],
      ['PUT', path(SAMPLE_TOKEN)],
      ['DELETE', path(SAMPLE_TOKEN, '/start')],
      ['POST', path('unknownToken')],
      ['POST', path('bad token')],
      ['POST', path('')],
      ['POST', path('a'.repeat(129))],
      ['POST', path(SAMPLE_TOKEN, '/pause')],
      ['POST', path(SAMPLE_TOKEN, '/start/again')],
      ['POST', `/hb/${SAMPLE_TOKEN}`],
    ];
    const answers = await Promise.all(refusals.map(([m, p]) => fake.receive(m, p).then(() => 'accepted', (e: unknown) => JSON.stringify(e instanceof ApiError ? { name: e.name, message: e.message, code: e.code, status: e.status, field: e.field } : String(e)))));
    expect(new Set(answers).size).toBe(1);
    expect(answers[0]).toContain('not_found');
    expect(await fake.runs(CHECK_ID, new AbortController().signal)).toEqual([]);
  });
});

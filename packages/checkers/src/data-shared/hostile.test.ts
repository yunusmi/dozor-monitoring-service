// A hostile, broken or slow server must neither end nor freeze the process. The seeded cases run in a child process that is killed
// from outside, so a synchronous loop, an uncaught exception and an unhandled rejection are all seen.
import { describe, expect, it } from 'vitest';
import { runChild, runHostile } from './testing/harness.ts';
import { cstring, httpResponse, int32, PG_BACKEND_MESSAGES, pgMessage, postgresCases, rabbitCases, redisCases } from './testing/hostile-cases.ts';
import { pgMayPrecede, rabbitMayAnswer, redisMayReply } from './testing/oracles.ts';

const DEADLINE_MS = 240_000;
const SEED = 72_001;
const CASES = { postgres: postgresCases, redis: redisCases, rabbitmq: rabbitCases } as const;

describe('hostile servers', () => {
  it('the harness itself sees a dying and a looping child', async () => {
    const file = new URL('./testing/broken-child.ts', import.meta.url);
    const dying = await runChild(file, ['throw'], 20_000);
    expect(dying.code).not.toBe(0);
    const looping = await runChild(file, ['loop'], 3000);
    expect(looping.killed).toBe(true);
    expect(looping.code).not.toBe(0);
  }, 40_000);

  it('the cases cover every backend message of PostgreSQL in every phase of both logins', () => {
    const names = postgresCases(SEED).map((item) => item.name);
    const phases = ['login', 'after AuthenticationOk', 'first query', 'probe', 'scram, before the first message of the server', 'scram, before the proof of the server', 'scram, after the proof of the server', 'scram, after AuthenticationOk', 'scram, first query'];
    for (const [label] of PG_BACKEND_MESSAGES) for (const phase of phases) expect(names.filter((name) => name.startsWith(`${phase} / ${label} / `)), `${phase} ${label}`).toHaveLength(18);
  });

  it('the cases of Redis cover AUTH, PING and INFO, with and without a password', () => {
    const cases = redisCases(SEED);
    for (const [phase, password] of [['auth', true], ['ping', false], ['info', false], ['authenticated ping', true], ['authenticated info', true]] as const) {
      const found = cases.filter((item) => item.name.startsWith(`${phase} / `));
      expect(found.length, phase).toBeGreaterThan(600);
      expect(found.every((item) => item.password === password), phase).toBe(true);
    }
  });

  it.each(['postgres', 'redis', 'rabbitmq'] as const)('the cases of %s have names of their own and are the same for the same seed', (checker) => {
    const names = CASES[checker](SEED).map((item) => item.name);
    expect(new Set(names).size).toBe(names.length);
    const flat = (seed: number): string[] =>
      CASES[checker](seed).map((item) => `${item.name}:${String(item.mayPass)}:${Buffer.concat(item.replies().filter((reply): reply is Buffer => typeof reply !== 'function')).toString('base64').slice(0, 400)}`);
    expect(flat(SEED)).toEqual(flat(SEED));
    expect(flat(SEED)).not.toEqual(flat(SEED + 1));
  });

  it.each(['postgres', 'redis', 'rabbitmq'] as const)(
    '%s survives every malformed, truncated, oversized and unexpected answer and accepts none of them',
    async (checker) => {
      const report = await runHostile(checker, SEED, DEADLINE_MS);
      const cases = CASES[checker](SEED);
      expect(report.cases).toBe(cases.length);
      expect(Object.values(report.codes).reduce((sum, count) => sum + count, 0)).toBe(report.cases);
      // the only silent cases wait for the deadline, everything else is decided by the answer itself
      expect(report.codes['timeout'] ?? 0).toBeLessThanOrEqual(cases.filter((item) => item.ending === 'hold' && !item.mustPass).length);
      expect(report.leaked).toBe(0);
      expect(report.resources).not.toContain('Timeout');
      expect(report.resources).not.toContain('TCPSocketWrap');
      // no single answer may hold the event loop; the margin is for a loaded machine
      expect(report.maxLagMs).toBeLessThan(1500);
      expect(report.rssGrowthMiB).toBeLessThan(250);
      // no exceptions by name: the oracle allows a pass or it is a wrong acceptance
      const allowed = new Set(cases.filter((item) => item.mayPass).map((item) => item.name));
      expect(report.passed.filter((name) => !allowed.has(name))).toEqual([]);
      // and the conversations are correct apart from what was put into them, otherwise nothing could ever pass wrongly
      const passed = new Set(report.passed);
      expect(cases.filter((item) => item.mustPass && !passed.has(item.name)).map((item) => item.name)).toEqual([]);
    },
    DEADLINE_MS + 30_000,
  );
});

describe('oracles', () => {
  it('allow only what the protocol allows', () => {
    const notice = pgMessage('N', Buffer.concat([cstring('SNOTICE'), Buffer.from([0])]));
    const parameter = pgMessage('S', Buffer.concat([cstring('a'), cstring('b')]));
    expect(pgMayPrecede(notice, 'scram')).toBe(true);
    expect(pgMayPrecede(parameter, 'ready')).toBe(true);
    expect(pgMayPrecede(parameter, 'login')).toBe(false);
    expect(pgMayPrecede(notice.subarray(0, notice.length - 1), 'login')).toBe(false);
    expect(pgMayPrecede(pgMessage('R', int32(0)), 'login')).toBe(false);
    expect(pgMayPrecede(pgMessage('Z', Buffer.from('I')), 'ready')).toBe(false);
    expect(pgMayPrecede(pgMessage('C', cstring('SELECT 1')), 'ready')).toBe(false);
    expect(redisMayReply(Buffer.from('+PONG\r\n'), 'ping')).toBe(true);
    expect(redisMayReply(Buffer.from('+PONG\r\n'), 'auth')).toBe(false);
    expect(redisMayReply(Buffer.from('+OK\r\n$-1\r\n'), 'auth')).toBe(false);
    expect(redisMayReply(Buffer.from('$2\r\nabc\r\n'), 'info')).toBe(false);
    expect(rabbitMayAnswer(httpResponse('{"status":"ok"}'), 'health')).toBe(true);
    for (const bad of [httpResponse('{"status":"ok"}', '204 No Content'), httpResponse('<html></html>'), httpResponse('{"status":"failed"}')]) expect(rabbitMayAnswer(bad, 'health')).toBe(false);
    expect(rabbitMayAnswer(httpResponse('{"items":[],"filtered_count":0}'), 'queues')).toBe(true);
    for (const bad of ['{"items":[],"filtered_count":50}', '{"items":[]}', '[{"name":"a"},{"name":"a"}]', '{"items":[],"filtered_count":0,"total_count":1}']) expect(rabbitMayAnswer(httpResponse(bad), 'queues'), bad).toBe(false);
  });
});

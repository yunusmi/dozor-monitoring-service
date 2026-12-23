// T-434 (found during the T-121 security review): the mail anybody can make sign-in send. On the real database of a slot
// (test/vitest.integration.config.ts of the API). Each block starts its own API with small limits; the clients are named in
// X-Forwarded-For behind TRUSTED_PROXIES 127.0.0.1, the way the address limit of the foundation reads them.
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createAppDatabase, parseDatabaseUrl } from '@dozor/database/client';
import { findUserIdByEmail } from '@dozor/database/models/core';
import { url } from '../../../test/slots.ts';
import { appDatabase } from '../../../test/support.ts';
import { defineApiModels } from '../../app/bootstrap.ts';
import type { ApiDatabase } from '../../app/index.ts';
import { type Answer, call, drain, newEmail, PASSWORD, SETTINGS, signedUp, startAuthApi, type TestAuthApi, waitForMail } from './integration-support.ts';
import type { AuthMailLimits, AuthSettings } from './settings.ts';

let database: ApiDatabase;

beforeAll(() => {
  database = appDatabase();
});

afterAll(async () => {
  await database.close();
});

const HOUR = 3_600_000;
const withLimits = (mailLimits: AuthMailLimits): AuthSettings => ({ ...SETTINGS, mailLimits });

async function withApi<T>(settings: AuthSettings, fn: (api: TestAuthApi) => Promise<T>, on: ApiDatabase = database): Promise<T> {
  const api = await startAuthApi(on, { settings, trustedProxies: ['127.0.0.1'] });
  try {
    return await fn(api);
  } finally {
    await drain(api);
    await api.close();
  }
}

const post = (api: TestAuthApi, path: string, body: unknown, client: string): Promise<Answer> =>
  call(api, path, { method: 'POST', body, headers: { 'x-forwarded-for': client } });

/** What a client sees of an answer, without the headers that differ per request anyway (Retry-After may tick a second between two). */
function seen(answer: Answer): unknown {
  const headers = Object.fromEntries([...answer.headers.entries()].filter(([name]) => !['date', 'x-request-id', 'content-length', 'etag', 'retry-after'].includes(name)));
  return { status: answer.status, body: answer.body, headers };
}

async function codesOf(userId: string): Promise<number> {
  return database.user(userId, ({ models, transaction }) => models.EmailCode.count({ where: { userId }, transaction }));
}

describe('the window per client: sign-up, resend and forgot together (T-434)', () => {
  const limits: AuthMailLimits = { perClientPerHour: 3, perIpv6BlockPerHour: 5, overflowPerHour: 1000, unconfirmedPerHour: 1000, perAccountPerHour: 1000, slots: { unconfirmed: 2, account: 4 } };

  it('three mail-making requests per client and hour, then 429 for every address alike, before anything is made', async () => {
    await withApi(withLimits(limits), async (api) => {
      const client = '198.51.100.10';
      const taken = newEmail();
      expect((await post(api, '/api/v1/auth/signup', { email: taken, password: PASSWORD }, client)).status).toBe(201);
      expect((await post(api, '/api/v1/auth/verify-email/resend', { email: newEmail() }, client)).status).toBe(202);
      expect((await post(api, '/api/v1/auth/password/forgot', { email: taken }, client)).status).toBe(202);

      const fresh = newEmail();
      const refused = [
        await post(api, '/api/v1/auth/password/forgot', { email: taken }, client),
        await post(api, '/api/v1/auth/password/forgot', { email: newEmail() }, client),
        await post(api, '/api/v1/auth/verify-email/resend', { email: taken }, client),
        await post(api, '/api/v1/auth/signup', { email: fresh, password: PASSWORD }, client),
      ];
      for (const answer of refused) {
        expect(answer.status).toBe(429);
        expect(answer.body.error?.code).toBe('rate_limited');
        expect(Number(answer.headers.get('retry-after'))).toBeGreaterThan(3_000);
      }
      // A known and an unknown address are refused exactly alike.
      expect(seen(refused[0] as Answer)).toEqual(seen(refused[1] as Answer));
      // The refused sign-up made no account.
      expect(await findUserIdByEmail(database, fresh)).toBeNull();

      // Another client is not affected; after the hour the first one may again.
      expect((await post(api, '/api/v1/auth/password/forgot', { email: newEmail() }, '198.51.100.11')).status).toBe(202);
      api.advance(HOUR);
      expect((await post(api, '/api/v1/auth/password/forgot', { email: newEmail() }, client)).status).toBe(202);
    });
  });

  it('an IPv6 client counts by its /64: rotating inside the block does not help, the next block is another client', async () => {
    await withApi(withLimits(limits), async (api) => {
      for (const client of ['2001:db8:5:6::1', '2001:db8:5:6::2', '2001:db8:5:6:ffff:ffff:ffff:fffe']) {
        expect((await post(api, '/api/v1/auth/password/forgot', { email: newEmail() }, client)).status).toBe(202);
      }
      expect((await post(api, '/api/v1/auth/password/forgot', { email: newEmail() }, '2001:db8:5:6:abcd::9')).status).toBe(429);
      // Another /64 of the same /48: its own window, but the /48 has 5 for all its /64s (3 used above).
      expect((await post(api, '/api/v1/auth/password/forgot', { email: newEmail() }, '2001:db8:5:7::1')).status).toBe(202);
      expect((await post(api, '/api/v1/auth/password/forgot', { email: newEmail() }, '2001:db8:5:8::1')).status).toBe(202);
      expect((await post(api, '/api/v1/auth/password/forgot', { email: newEmail() }, '2001:db8:5:9::1')).status).toBe(429);
      // Another /48 is another site.
      expect((await post(api, '/api/v1/auth/password/forgot', { email: newEmail() }, '2001:db8:6:1::1')).status).toBe(202);
    });
  });
});

describe('a cap per confirmed account (T-434 review B1)', () => {
  it('an attacker who exhausts the caps of their own accounts does not stop the reset mail of another account; the answers never change', async () => {
    const limits: AuthMailLimits = { perClientPerHour: 1000, perIpv6BlockPerHour: 1000, overflowPerHour: 1000, unconfirmedPerHour: 1000, perAccountPerHour: 2, slots: { unconfirmed: 2, account: 4 } };
    await withApi(withLimits(limits), async (api) => {
      const attacker = '198.51.100.40';
      const own = [await signedUp(api), await signedUp(api), await signedUp(api)];
      const victim = await signedUp(api);
      const answers: Answer[] = [];
      // Three forgot per own account (past the pause of one minute each time): two links each, the third withheld.
      for (let round = 0; round < 3; round += 1) {
        api.advance(61_000);
        for (const account of own) answers.push(await post(api, '/api/v1/auth/password/forgot', { email: account.email }, attacker));
      }
      await drain(api);
      for (const account of own) expect(api.mails.filter((m) => m.to === account.email && m.kind === 'password_reset')).toHaveLength(2);
      // The withheld ones answered exactly like the ones that mailed.
      for (const answer of answers) expect(seen(answer)).toEqual(seen(answers[0] as Answer));
      expect(api.logs.filter((line) => line.includes('auth.mail_dropped') && line.includes('account_cap')).length).toBeGreaterThan(0);
      expect(api.logs.filter((line) => line.includes('auth.mail_dropped')).join('\n')).not.toContain(own[0]?.email ?? '@');

      // The real owner of another account still gets the link.
      const sent = api.mails.length;
      expect((await post(api, '/api/v1/auth/password/forgot', { email: victim.email }, '192.0.2.77')).status).toBe(202);
      expect((await waitForMail(api, victim.email, 'password_reset', sent)).kind).toBe('password_reset');
    });
  });
});

describe('budgets per audience (T-434)', () => {
  it('over the budget of unconfirmed addresses no code or link is made and nothing is mailed; the answers stay the same; accounts keep theirs', async () => {
    const limits: AuthMailLimits = { perClientPerHour: 1000, perIpv6BlockPerHour: 1000, overflowPerHour: 1000, unconfirmedPerHour: 2, perAccountPerHour: 2, slots: { unconfirmed: 2, account: 4 } };
    await withApi(withLimits(limits), async (api) => {
      const client = '198.51.100.20';
      // The first mail of the unconfirmed budget: the code of this account, which is then confirmed.
      const owner = await signedUp(api);
      const first = newEmail();
      const second = newEmail();
      const within = await post(api, '/api/v1/auth/signup', { email: first, password: PASSWORD }, client);
      await waitForMail(api, first, 'verify_code');
      const over = await post(api, '/api/v1/auth/signup', { email: second, password: PASSWORD }, client);
      expect(seen(over)).toEqual(seen(within));
      await drain(api);
      expect(api.mails.some((m) => m.to === second)).toBe(false);
      const secondId = await findUserIdByEmail(database, second);
      if (secondId === null) throw new Error('the account of the sign-up is made anyway');
      expect(await codesOf(secondId)).toBe(0);

      // Mail to a confirmed account has a cap of its own: the flood above used none of it. (Past the pause of the sign-up mail.)
      api.advance(61_000);
      const sent = api.mails.length;
      expect((await post(api, '/api/v1/auth/password/forgot', { email: owner.email }, client)).status).toBe(202);
      expect((await waitForMail(api, owner.email, 'password_reset', sent)).kind).toBe('password_reset');

      // Resend and forgot of the unconfirmed account count with the unconfirmed addresses: over the budget, nothing.
      api.advance(61_000);
      expect((await post(api, '/api/v1/auth/verify-email/resend', { email: second }, client)).status).toBe(202);
      api.advance(61_000);
      expect((await post(api, '/api/v1/auth/password/forgot', { email: second }, client)).status).toBe(202);
      await drain(api);
      expect(api.mails.some((m) => m.to === second)).toBe(false);
      expect(await codesOf(secondId)).toBe(0);
      const resets = await database.user(secondId, ({ models, transaction }) => models.PasswordResetToken.count({ where: { userId: secondId }, transaction }));
      expect(resets).toBe(0);

      // The drop is logged without the address.
      const dropped = api.logs.filter((line) => line.includes('auth.mail_dropped'));
      expect(dropped.length).toBeGreaterThan(0);
      expect(dropped.join('\n')).not.toContain(second);

      // A new hour, a new budget: the code goes out.
      api.advance(HOUR);
      const before = api.mails.length;
      expect((await post(api, '/api/v1/auth/verify-email/resend', { email: second }, client)).status).toBe(202);
      expect((await waitForMail(api, second, 'verify_code', before)).kind).toBe('verify_code');
    });
  });
});

/** An API on a pool of ONE connection; the pool is closed even when the API does not start. */
async function withTightPool<T>(fn: (small: TestAuthApi, tight: ApiDatabase) => Promise<T>): Promise<T> {
  const tight = createAppDatabase(
    { ...parseDatabaseUrl(url('dozor_app')), tls: false, poolMax: 1, acquireTimeoutMs: 1_500, connectTimeoutMs: 15_000, scopeTimeoutMs: 30_000, applicationName: 'dozor-api-it-t434' },
    defineApiModels,
  );
  try {
    return await withApi(SETTINGS, (small) => fn(small, tight), tight);
  } finally {
    await tight.close();
  }
}

describe('resend and forgot answer before reading anything (T-434, Q-73 timing)', () => {
  it('with the only connection of the pool held, forgot and resend still answer at once and alike for known and unknown addresses; the work follows', async () => {
    await withTightPool(async (small, tight) => {
      const client = '198.51.100.30';
      const { email: known, userId } = await signedUp(small);
      const pending = newEmail();
      expect((await post(small, '/api/v1/auth/signup', { email: pending, password: PASSWORD }, client)).status).toBe(201);
      await waitForMail(small, pending, 'verify_code');
      await drain(small);
      small.advance(61_000);
      const before = small.mails.length;
      // An answer that needed the database would wait for the held connection until the acquire time-out (1.5 s) and then be a 503.
      const answers = await tight.user(userId, async () => {
        const started = Date.now();
        const out = {
          forgotKnown: await post(small, '/api/v1/auth/password/forgot', { email: known }, client),
          forgotUnknown: await post(small, '/api/v1/auth/password/forgot', { email: newEmail() }, client),
          resendPending: await post(small, '/api/v1/auth/verify-email/resend', { email: pending }, client),
          resendUnknown: await post(small, '/api/v1/auth/verify-email/resend', { email: newEmail() }, client),
        };
        return { ...out, ms: Date.now() - started };
      });
      expect(answers.ms).toBeLessThan(1_500);
      expect(answers.forgotKnown.status).toBe(202);
      expect(seen(answers.forgotKnown)).toEqual(seen(answers.forgotUnknown));
      expect(answers.resendPending.status).toBe(202);
      expect(seen(answers.resendPending)).toEqual(seen(answers.resendUnknown));
      // Once the connection is free, the link and the code are made and mailed.
      expect((await waitForMail(small, known, 'password_reset', before)).kind).toBe('password_reset');
      expect((await waitForMail(small, pending, 'verify_code', before)).kind).toBe('verify_code');
    });
  });
});

import { describe, expect, it } from 'vitest';
import { FcmClient, fcmOutcome, type FetchLike, GOOGLE_TOKEN_URI, type ServiceAccount } from './fcm.ts';
import { rsa, verifyRs256 } from './keys.test-support.ts';
import { fcmMessage } from './payload.ts';
import type { HttpAnswer } from './provider.ts';

const NOW = 1_800_000_000_000;
const fcmError = (status: number, code: string | null, googleStatus = 'X'): HttpAnswer => ({
  status,
  headers: {},
  body: JSON.stringify({
    error: {
      code: status,
      message: 'Requested entity was not found. token=secret',
      status: googleStatus,
      details: code === null ? [] : [{ '@type': 'type.googleapis.com/google.firebase.fcm.v1.FcmError', errorCode: code }],
    },
  }),
});

describe('fcmOutcome: what an answer of FCM means', () => {
  it.each([
    [{ status: 200, headers: {}, body: '{"name":"projects/p/messages/1"}' }, { kind: 'sent' }],
    [fcmError(404, 'UNREGISTERED', 'NOT_FOUND'), { kind: 'device_invalid', reason: 'fcm.404_UNREGISTERED' }],
    [fcmError(400, 'UNREGISTERED'), { kind: 'device_invalid', reason: 'fcm.400_UNREGISTERED' }],
    // a 404 without UNREGISTERED (a wrong project id, a proxy) never removes a device
    [fcmError(404, null, 'NOT_FOUND'), { kind: 'failed', reason: 'fcm.404_NOT_FOUND' }],
    [{ status: 404, headers: {}, body: 'Not Found' }, { kind: 'failed', reason: 'fcm.404_other' }],
    // a bad payload of ours must not remove every device
    [fcmError(400, 'INVALID_ARGUMENT', 'INVALID_ARGUMENT'), { kind: 'failed', reason: 'fcm.400_INVALID_ARGUMENT' }],
    [fcmError(403, 'SENDER_ID_MISMATCH'), { kind: 'failed', reason: 'fcm.403_SENDER_ID_MISMATCH' }],
    [fcmError(401, 'THIRD_PARTY_AUTH_ERROR'), { kind: 'retry', reason: 'fcm.401_THIRD_PARTY_AUTH_ERROR' }],
    [{ ...fcmError(429, 'QUOTA_EXCEEDED'), headers: { 'retry-after': '120' } }, { kind: 'retry', reason: 'fcm.429_QUOTA_EXCEEDED', retryAfterMs: 120_000 }],
    [fcmError(503, 'UNAVAILABLE'), { kind: 'retry', reason: 'fcm.503_UNAVAILABLE' }],
    [fcmError(500, 'INTERNAL'), { kind: 'retry', reason: 'fcm.500_INTERNAL' }],
    [fcmError(400, null, 'FAILED_PRECONDITION'), { kind: 'failed', reason: 'fcm.400_FAILED_PRECONDITION' }],
    [{ status: 502, headers: {}, body: 'bad gateway' }, { kind: 'failed', reason: 'fcm.502_other' }],
  ])('%#', (given, expected) => {
    const outcome = fcmOutcome(given, NOW);
    expect(outcome).toEqual(expected);
    // the message of Google is never copied into the reason
    expect(JSON.stringify(outcome)).not.toContain('secret');
  });
});

interface Call {
  readonly url: string;
  readonly headers: Readonly<Record<string, string>>;
  readonly body: string;
}

function fakeFetch(handler: (call: Call) => { status: number; body: string; headers?: Record<string, string> }): FetchLike & { calls: Call[] } {
  const calls: Call[] = [];
  const fetch: FetchLike = (url, init) => {
    const call = { url, headers: init.headers, body: init.body };
    calls.push(call);
    const answer = handler(call);
    return Promise.resolve({
      status: answer.status,
      headers: { get: (name: string) => answer.headers?.[name.toLowerCase()] ?? null },
      text: () => Promise.resolve(answer.body),
    });
  };
  return Object.assign(fetch, { calls });
}

const ACCOUNT: ServiceAccount = { projectId: 'dozor-test', clientEmail: 'push@dozor-test.iam.gserviceaccount.com', privateKeyId: 'abc123', key: rsa.privateKey };
const REGISTRATION = `fcm-token_${'x'.repeat(140)}:APA91b`;
const MESSAGE = fcmMessage({
  event: 'critical',
  severity: 'critical',
  alertTitle: 't',
  alertBody: 'b',
  incident: { id: '0190a5b2-0000-7000-8000-000000000001', number: 7, severity: 'critical', title: 'x', envId: '0190a5b2-0000-7000-8000-000000000002', escalateAtMs: null },
  actionToken: `dz_ack_${'c'.repeat(49)}`,
  recipient: null,
});

function google(sendStatus = 200): (call: Call) => { status: number; body: string } {
  let tokens = 0;
  return (call) => {
    if (call.url === GOOGLE_TOKEN_URI) {
      tokens += 1;
      return { status: 200, body: JSON.stringify({ access_token: `ya29.token-${tokens}`, expires_in: 3599, token_type: 'Bearer' }) };
    }
    return sendStatus === 200 ? { status: 200, body: '{"name":"projects/dozor-test/messages/1"}' } : { status: sendStatus, body: '{}' };
  };
}

describe('FcmClient', () => {
  it('exchanges an RS256 assertion of the service account for an access token, then sends a HIGH data message', async () => {
    const fetch = fakeFetch(google());
    const client = new FcmClient({ account: ACCOUNT, fetch, now: () => NOW });
    const result = await client.send(REGISTRATION, MESSAGE, { ttlMs: 1_800_000, collapseKey: '0190a5b2-0000-7000-8000-000000000001' }, new AbortController().signal);
    expect(result).toEqual({ kind: 'sent' });
    const [exchange, send] = fetch.calls;
    expect(exchange?.url).toBe(GOOGLE_TOKEN_URI);
    expect(exchange?.headers['content-type']).toBe('application/x-www-form-urlencoded');
    const form = new URLSearchParams(exchange?.body ?? '');
    expect(form.get('grant_type')).toBe('urn:ietf:params:oauth:grant-type:jwt-bearer');
    expect(verifyRs256(form.get('assertion') ?? '', rsa.publicKey)).toEqual({
      header: { kid: 'abc123', alg: 'RS256', typ: 'JWT' },
      claims: {
        iss: 'push@dozor-test.iam.gserviceaccount.com',
        scope: 'https://www.googleapis.com/auth/firebase.messaging',
        aud: GOOGLE_TOKEN_URI,
        iat: NOW / 1000,
        exp: NOW / 1000 + 3600,
      },
    });
    expect(send?.url).toBe('https://fcm.googleapis.com/v1/projects/dozor-test/messages:send');
    expect(send?.headers['authorization']).toBe('Bearer ya29.token-1');
    expect(JSON.parse(send?.body ?? '')).toEqual({
      message: {
        token: REGISTRATION,
        data: MESSAGE.data,
        android: { priority: 'HIGH', ttl: '1800s', collapse_key: '0190a5b2-0000-7000-8000-000000000001' },
      },
    });
  });

  it('keeps the access token until shortly before it expires; a 401 drops it', async () => {
    let now = NOW;
    const fetch = fakeFetch(google());
    const client = new FcmClient({ account: ACCOUNT, fetch, now: () => now });
    const send = () => client.send(REGISTRATION, MESSAGE, { ttlMs: 0, collapseKey: null }, new AbortController().signal);
    await send();
    await send();
    expect(fetch.calls.filter((call) => call.url === GOOGLE_TOKEN_URI)).toHaveLength(1);
    now += 56 * 60_000;
    await send();
    expect(fetch.calls.filter((call) => call.url === GOOGLE_TOKEN_URI)).toHaveLength(2);

    const refusing = fakeFetch(google(401));
    const other = new FcmClient({ account: ACCOUNT, fetch: refusing, now: () => NOW });
    const first = await other.send(REGISTRATION, MESSAGE, { ttlMs: 0, collapseKey: null }, new AbortController().signal);
    expect(first.kind).toBe('retry');
    await other.send(REGISTRATION, MESSAGE, { ttlMs: 0, collapseKey: null }, new AbortController().signal);
    expect(refusing.calls.filter((call) => call.url === GOOGLE_TOKEN_URI)).toHaveLength(2);
  });

  it('the first caller giving up does not fail the shared token exchange of the others', async () => {
    let release: () => void = () => undefined;
    const gate = new Promise<void>((resolve) => (release = resolve));
    const signals: AbortSignal[] = [];
    const fetch: FetchLike = async (url, init) => {
      if (url === GOOGLE_TOKEN_URI) {
        signals.push(init.signal);
        await gate;
        return { status: 200, headers: { get: () => null }, text: () => Promise.resolve(JSON.stringify({ access_token: 'ya29.shared', expires_in: 3599 })) };
      }
      return { status: 200, headers: { get: () => null }, text: () => Promise.resolve('{}') };
    };
    const client = new FcmClient({ account: ACCOUNT, fetch, now: () => NOW });
    const impatient = new AbortController();
    const first = client.send(REGISTRATION, MESSAGE, { ttlMs: 0, collapseKey: null }, impatient.signal);
    const second = client.send(REGISTRATION, MESSAGE, { ttlMs: 0, collapseKey: null }, new AbortController().signal);
    impatient.abort();
    expect(await first).toEqual({ kind: 'retry', reason: 'fcm.auth_aborted' });
    // the exchange runs on its own timeout, not on the signal of the caller that started it
    expect(signals).toHaveLength(1);
    expect(signals[0]?.aborted).toBe(false);
    release();
    expect(await second).toEqual({ kind: 'sent' });
  });

  it('an already aborted signal starts no token exchange', async () => {
    const fetch = fakeFetch(google());
    const aborted = new AbortController();
    aborted.abort();
    expect(await new FcmClient({ account: ACCOUNT, fetch, now: () => NOW }).send(REGISTRATION, MESSAGE, { ttlMs: 0, collapseKey: null }, aborted.signal)).toEqual({
      kind: 'retry',
      reason: 'fcm.auth_aborted',
    });
    expect(fetch.calls).toEqual([]);
  });

  it('a failed token exchange that its only caller stopped waiting for is no unhandled rejection', async () => {
    const unhandled: unknown[] = [];
    const listener = (reason: unknown): void => {
      unhandled.push(reason);
    };
    process.on('unhandledRejection', listener);
    try {
      let fail: () => void = () => undefined;
      const gate = new Promise<void>((resolve) => (fail = resolve));
      const fetch: FetchLike = async () => {
        await gate;
        throw new Error('ECONNRESET');
      };
      const client = new FcmClient({ account: ACCOUNT, fetch, now: () => NOW });
      const caller = new AbortController();
      const send = client.send(REGISTRATION, MESSAGE, { ttlMs: 0, collapseKey: null }, caller.signal);
      // the only caller gives up while the exchange runs, then the exchange fails with nobody waiting
      caller.abort();
      expect(await send).toEqual({ kind: 'retry', reason: 'fcm.auth_aborted' });
      fail();
      await new Promise((resolve) => setTimeout(resolve, 50));
      // an already aborted caller starts nothing either, so nothing can reject unseen
      const aborted = new AbortController();
      aborted.abort();
      expect(await client.send(REGISTRATION, MESSAGE, { ttlMs: 0, collapseKey: null }, aborted.signal)).toEqual({ kind: 'retry', reason: 'fcm.auth_aborted' });
      await new Promise((resolve) => setTimeout(resolve, 50));
      expect(unhandled).toEqual([]);
    } finally {
      process.off('unhandledRejection', listener);
    }
  });

  it('a refused token exchange is a retry naming the OAuth error code only', async () => {
    const fetch = fakeFetch(() => ({ status: 400, body: JSON.stringify({ error: 'invalid_grant', error_description: 'Invalid JWT Signature.' }) }));
    const result = await new FcmClient({ account: ACCOUNT, fetch, now: () => NOW }).send(REGISTRATION, MESSAGE, { ttlMs: 0, collapseKey: null }, new AbortController().signal);
    expect(result).toEqual({ kind: 'retry', reason: 'fcm.auth_status_400_invalid_grant' });
  });

  it('a network failure is retried; a malformed registration token is an invalid device without a request', async () => {
    const failing: FetchLike = () => Promise.reject(new Error('ECONNRESET'));
    expect(await new FcmClient({ account: ACCOUNT, fetch: failing }).send(REGISTRATION, MESSAGE, { ttlMs: 0, collapseKey: null }, new AbortController().signal)).toEqual({
      kind: 'retry',
      reason: 'fcm.auth_network',
    });
    const fetch = fakeFetch(google());
    expect(await new FcmClient({ account: ACCOUNT, fetch }).send('bad token', MESSAGE, { ttlMs: 0, collapseKey: null }, new AbortController().signal)).toEqual({
      kind: 'device_invalid',
      reason: 'fcm.malformed_device_token',
    });
    expect(fetch.calls).toEqual([]);
  });
});

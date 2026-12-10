import { describe, expect, it } from 'vitest';
import { ApnsClient, apnsOutcome, type ApnsTransport } from './apns.ts';
import { ApnsProviderToken } from './jwt.ts';
import { ec, verifyEs256 } from './keys.test-support.ts';
import { apnsMessage } from './payload.ts';
import type { HttpAnswer } from './provider.ts';

const NOW = 1_800_000_000_000;
const answer = (status: number, reason?: string, headers: Record<string, string> = {}): HttpAnswer => ({
  status,
  headers,
  body: reason === undefined ? '' : JSON.stringify({ reason }),
});

describe('apnsOutcome: what an answer of APNs means', () => {
  it.each([
    [answer(200), { kind: 'sent' }],
    [answer(410, 'Unregistered'), { kind: 'device_invalid', reason: 'apns.410_Unregistered' }],
    [answer(410, 'ExpiredToken'), { kind: 'device_invalid', reason: 'apns.410_ExpiredToken' }],
    // also the answer to a token of the other APNs environment: a wrong APNS_ENVIRONMENT must not remove every device
    [answer(400, 'BadDeviceToken'), { kind: 'failed', reason: 'apns.400_BadDeviceToken' }],
    // a wrong bundle id must not remove every device
    [answer(400, 'DeviceTokenNotForTopic'), { kind: 'failed', reason: 'apns.400_DeviceTokenNotForTopic' }],
    [answer(400, 'BadCollapseId'), { kind: 'failed', reason: 'apns.400_BadCollapseId' }],
    [answer(403, 'InvalidProviderToken'), { kind: 'failed', reason: 'apns.403_InvalidProviderToken' }],
    [answer(403, 'ExpiredProviderToken'), { kind: 'retry', reason: 'apns.403_ExpiredProviderToken' }],
    [answer(413, 'PayloadTooLarge'), { kind: 'failed', reason: 'apns.413_PayloadTooLarge' }],
    [answer(429, 'TooManyRequests'), { kind: 'retry', reason: 'apns.429_TooManyRequests' }],
    [answer(500, 'InternalServerError'), { kind: 'retry', reason: 'apns.500_InternalServerError' }],
    [answer(503, 'ServiceUnavailable', { 'retry-after': '30' }), { kind: 'retry', reason: 'apns.503_ServiceUnavailable', retryAfterMs: 30_000 }],
    [{ status: 502, headers: {}, body: '<html>' }, { kind: 'failed', reason: 'apns.502_other' }],
  ])('%j -> %j', (given, expected) => {
    expect(apnsOutcome(given, NOW)).toEqual(expected);
  });

  it('a reason that is not a plain code never reaches a log line', () => {
    expect(apnsOutcome({ status: 400, headers: {}, body: JSON.stringify({ reason: 'a b\nc' }) }, NOW)).toEqual({ kind: 'failed', reason: 'apns.400_other' });
  });
});

interface Sent {
  readonly path: string;
  readonly headers: Readonly<Record<string, string>>;
  readonly body: string;
}

function fakeTransport(answers: (HttpAnswer | Error)[]): ApnsTransport & { sent: Sent[] } {
  const sent: Sent[] = [];
  return {
    sent,
    post: (path, headers, body) => {
      sent.push({ path, headers, body });
      const next = answers.shift() ?? answer(200);
      return next instanceof Error ? Promise.reject(next) : Promise.resolve(next);
    },
    close: () => Promise.resolve(),
  };
}

const DEVICE = 'a1b2c3d4'.repeat(8);
const MESSAGE = apnsMessage(
  {
    event: 'critical',
    severity: 'critical',
    alertTitle: 'Критический инцидент #1: x',
    alertBody: 'b',
    incident: { id: '0190a5b2-0000-7000-8000-000000000001', number: 1, severity: 'critical', title: 'x', envId: '0190a5b2-0000-7000-8000-000000000002', escalateAtMs: null },
    actionToken: `dz_ack_${'b'.repeat(49)}`,
    recipient: null,
  },
  true,
);

describe('ApnsClient', () => {
  const client = (transport: ApnsTransport, now = () => NOW) =>
    new ApnsClient({ transport, token: new ApnsProviderToken({ key: ec.privateKey, keyId: 'KEY1234567', teamId: 'TEAM123456' }), topic: 'dev.dozor.app', now });

  it('posts to /3/device/<token> with a provider token signed by the key, the topic, push type, priority, expiry and collapse id', async () => {
    const transport = fakeTransport([answer(200)]);
    const result = await client(transport).send(DEVICE, MESSAGE, { expiresAtMs: NOW + 1_800_000, collapseId: '0190a5b2-0000-7000-8000-000000000001' }, new AbortController().signal);
    expect(result).toEqual({ kind: 'sent' });
    const [request] = transport.sent;
    expect(request?.path).toBe(`/3/device/${DEVICE}`);
    expect(request?.headers).toMatchObject({
      'apns-topic': 'dev.dozor.app',
      'apns-push-type': 'alert',
      'apns-priority': '10',
      'apns-expiration': String((NOW + 1_800_000) / 1000),
      'apns-collapse-id': '0190a5b2-0000-7000-8000-000000000001',
      'content-type': 'application/json',
    });
    const bearer = request?.headers['authorization'] ?? '';
    expect(bearer.startsWith('bearer ')).toBe(true);
    expect(verifyEs256(bearer.slice('bearer '.length), ec.publicKey)).toEqual({
      header: { kid: 'KEY1234567', alg: 'ES256' },
      claims: { iss: 'TEAM123456', iat: NOW / 1000 },
    });
    expect(JSON.parse(request?.body ?? '')).toEqual(MESSAGE.payload);
  });

  it('a device token that is not hex is never put into a path', async () => {
    const transport = fakeTransport([]);
    const result = await client(transport).send('../../x', MESSAGE, { expiresAtMs: NOW, collapseId: null }, new AbortController().signal);
    expect(result).toEqual({ kind: 'device_invalid', reason: 'apns.malformed_device_token' });
    expect(transport.sent).toEqual([]);
  });

  it('a network failure is retried', async () => {
    const result = await client(fakeTransport([new Error('ECONNRESET')])).send(DEVICE, MESSAGE, { expiresAtMs: NOW, collapseId: null }, new AbortController().signal);
    expect(result).toEqual({ kind: 'retry', reason: 'apns.network' });
  });

  it('ExpiredProviderToken makes the next send use a new provider token (after Apple\'s 20 minutes)', async () => {
    let now = NOW;
    const transport = fakeTransport([answer(403, 'ExpiredProviderToken'), answer(200)]);
    const apns = client(transport, () => now);
    expect((await apns.send(DEVICE, MESSAGE, { expiresAtMs: NOW, collapseId: null }, new AbortController().signal)).kind).toBe('retry');
    now += 21 * 60_000;
    await apns.send(DEVICE, MESSAGE, { expiresAtMs: now, collapseId: null }, new AbortController().signal);
    expect(transport.sent[0]?.headers['authorization']).not.toBe(transport.sent[1]?.headers['authorization']);
  });
});

import { randomBytes } from 'node:crypto';
import { createServer, type IncomingMessage, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { createNetworkPolicy, type DnsTransport } from '@dozor/checkers/cloud';
import { webhookCanonicalString } from '@dozor/core/notify';
import { encrypt } from '@dozor/crypto/envelope';
import { verifyWebhook } from '@dozor/crypto/hmac';
import { parseKeyring } from '@dozor/crypto/keyring';
import { Secret } from '@dozor/crypto/redact';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { TakenRow } from '../core/consumer.ts';
import { fakeQuery, fakeTenant, memoryLogger } from '../core/fakes.test-support.ts';
import { type HttpOutcome, postJson, retryAfterMs, type WebhookHttpSettings } from './http.ts';
import { secretName, WebhookSender, webhookOutcome } from './webhook.ts';

const dns = (answers: Record<string, readonly string[]>): DnsTransport => ({
  query: ({ name, type }) => {
    const found = answers[`${type} ${name}`];
    return found === undefined ? Promise.reject(Object.assign(new Error('nx'), { code: 'ENOTFOUND' })) : Promise.resolve(found);
  },
});

const publicOnly = (answers: Record<string, readonly string[]>): WebhookHttpSettings => ({
  dns: dns(answers),
  policy: createNetworkPolicy({ addresses: { kind: 'public_only' }, denyCidrs: ['203.0.113.0/24'], ports: [443] }),
  families: [4, 6],
  schemes: ['https:'],
  timeoutMs: 2000,
});

const post = (settings: WebhookHttpSettings, url: string): Promise<HttpOutcome> => postJson(settings, url, {}, '{}', new AbortController().signal);

describe('SSRF protection', () => {
  it('refuses private, loopback, link-local and metadata addresses, as literals and behind names', async () => {
    for (const ip of ['127.0.0.1', '10.0.0.5', '192.168.1.1', '169.254.169.254', '[::1]', '[fd00::1]', '0.0.0.0', '203.0.113.7']) {
      expect(await post(publicOnly({}), `https://${ip}/hook`)).toEqual({ kind: 'refused', reason: 'address_forbidden' });
    }
    for (const spelling of ['2130706433', '0x7f.1', '017700000001']) {
      expect(await post(publicOnly({}), `https://${spelling}/hook`)).toEqual({ kind: 'refused', reason: 'address_forbidden' });
    }
    const internal = publicOnly({ 'A hooks.example.test': ['10.1.2.3'] });
    expect(await post(internal, 'https://hooks.example.test/x')).toEqual({ kind: 'refused', reason: 'address_forbidden' });
  });

  it('one forbidden address among the answers refuses the whole name', async () => {
    const mixed = publicOnly({ 'A hooks.example.test': ['93.184.216.34'], 'AAAA hooks.example.test': ['::1'] });
    expect(await post(mixed, 'https://hooks.example.test/x')).toEqual({ kind: 'refused', reason: 'address_forbidden' });
  });

  it('refuses other schemes, credentials, other ports and garbage', async () => {
    const s = publicOnly({});
    expect(await post(s, 'http://93.184.216.34/x')).toEqual({ kind: 'refused', reason: 'scheme_forbidden' });
    expect(await post(s, 'file:///etc/passwd')).toEqual({ kind: 'refused', reason: 'scheme_forbidden' });
    expect(await post(s, 'https://user:pw@93.184.216.34/x')).toEqual({ kind: 'refused', reason: 'credentials_in_url' });
    expect(await post(s, 'https://93.184.216.34:8443/x')).toEqual({ kind: 'refused', reason: 'port_forbidden' });
    expect(await post(s, 'not a url')).toEqual({ kind: 'refused', reason: 'url_invalid' });
  });

  it('a name that does not resolve is a network failure (retried), not a refusal', async () => {
    expect(await post(publicOnly({}), 'https://nowhere.example.test/x')).toEqual({ kind: 'network', reason: 'dns.ENOTFOUND' });
  });
});

describe('outcomes', () => {
  it('maps answers to the outbox', () => {
    expect(webhookOutcome({ kind: 'response', status: 204, retryAfterMs: null })).toEqual({ kind: 'sent' });
    expect(webhookOutcome({ kind: 'response', status: 503, retryAfterMs: 5000 })).toEqual({ kind: 'retry', reason: 'webhook.status_503', retryAfterMs: 5000 });
    expect(webhookOutcome({ kind: 'response', status: 429, retryAfterMs: null }).kind).toBe('retry');
    expect(webhookOutcome({ kind: 'response', status: 302, retryAfterMs: null }).kind).toBe('failed');
    expect(webhookOutcome({ kind: 'response', status: 404, retryAfterMs: null }).kind).toBe('failed');
    expect(webhookOutcome({ kind: 'refused', reason: 'address_forbidden' })).toEqual({ kind: 'failed', reason: 'webhook.address_forbidden' });
    expect(webhookOutcome({ kind: 'network', reason: 'ECONNRESET' }).kind).toBe('retry');
  });

  it('reads Retry-After as seconds or a date, bounded', () => {
    expect(retryAfterMs('120', 0)).toBe(120_000);
    expect(retryAfterMs('999999999', 0)).toBe(3_600_000);
    expect(retryAfterMs(new Date(10_000).toUTCString(), 0)).toBe(10_000);
    expect(retryAfterMs('soon', 0)).toBeNull();
    expect(retryAfterMs(undefined, 0)).toBeNull();
  });

  it('reads the secret reference of a config', () => {
    expect(secretName({ url: 'x' })).toEqual({ name: null });
    expect(secretName({ hmac_secret: { secret: 'HOOK_KEY' } })).toEqual({ name: 'HOOK_KEY' });
    expect(secretName({ hmac_secret: 'raw-value' })).toBe('malformed');
    expect(secretName(null)).toBe('malformed');
  });
});

// ---- a signed delivery against a local receiver (loopback allowed only by the policy of this test) ----

const ORG = '01890000-0000-7000-8000-000000000001';
const INCIDENT = '01890000-0000-7000-8000-000000000002';
const ENV = '01890000-0000-7000-8000-000000000003';
const CHANNEL = '01890000-0000-7000-8000-0000000000a2';
const SECRET_ID = '01890000-0000-7000-8000-0000000000d1';
const NOW = Date.UTC(2026, 11, 5, 12, 0);
const keyring = parseKeyring(`k1:active:${randomBytes(32).toString('base64')}`);

interface Received {
  readonly headers: IncomingMessage['headers'];
  readonly body: string;
}

let server: Server;
let port = 0;
const received: Received[] = [];
let status = 200;

beforeAll(async () => {
  server = createServer((request, response) => {
    let body = '';
    request.setEncoding('utf8');
    request.on('data', (chunk: string) => (body += chunk));
    request.on('end', () => {
      received.push({ headers: request.headers, body });
      response.writeHead(status, status === 503 ? { 'retry-after': '7' } : {});
      response.end('ok');
    });
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  port = (server.address() as AddressInfo).port;
});

afterAll(async () => {
  await new Promise((resolve) => server.close(resolve));
});

function sender(secretValue: string | null, config: Record<string, unknown> = {}) {
  const envelope = secretValue === null ? null : encrypt(keyring, { purpose: 'secret-value', orgId: ORG, secretId: SECRET_ID, environmentId: null }, new Secret(secretValue));
  const { query } = fakeQuery(
    () => NOW,
    (sql) => {
      if (sql.includes('FROM notification_channels'))
        return [{ id: CHANNEL, type: 'webhook', enabled: true, config: { url: `http://hooks.example.test:${port}/in`, ...config } }];
      if (sql.includes('FROM secrets')) return envelope === null ? [] : [{ secret_id: SECRET_ID, env_id: null, value_enc: envelope }];
      if (sql.includes('FROM incidents'))
        return [{ id: INCIDENT, number: 3, title: 'API down', status: 'triggered', severity: 'critical', env_id: ENV, env_name: 'Prod', started_at: new Date(NOW), escalation_policy_snapshot: {}, escalation_plan_base: 0, escalation_level: 0 }];
      return undefined;
    },
  );
  const http: WebhookHttpSettings = {
    dns: dns({ 'A hooks.example.test': ['127.0.0.1'] }),
    policy: createNetworkPolicy({ addresses: { kind: 'allow_list', cidrs: ['127.0.0.1/32'] }, denyCidrs: [], ports: 'any' }),
    families: [4],
    schemes: ['http:'],
    timeoutMs: 2000,
  };
  const logger = memoryLogger();
  return { sender: new WebhookSender({ app: fakeTenant(query), logger, http, keyring, now: () => NOW }), logger };
}

const row: TakenRow = {
  orgId: ORG,
  id: '99',
  kind: 'webhook',
  attempts: 0,
  maxAttempts: 5,
  createdAtMs: NOW,
  dueAtMs: null,
  nowMs: NOW,
  message: {
    kind: 'delivery',
    payload: {
      v: 1,
      source: 'delivery',
      parent: '98',
      key: 'k',
      channel: 'webhook',
      event: 'critical',
      subject: { type: 'incident', incidentId: INCIDENT, envId: ENV, severity: 'critical', reason: 'opened', audience: 'step0' },
      target: { type: 'channel', channelId: CHANNEL },
      cancelOnAck: false,
    },
  },
};

const signal = new AbortController().signal;
const SECRET = 'dz_whsec_0123456789abcdefghijklmnopqrstuv';

describe('WebhookSender', () => {
  it('posts a JSON body signed with HMAC that the receiver can verify', async () => {
    received.length = 0;
    status = 200;
    const { sender: s } = sender(SECRET, { hmac_secret: { secret: 'HOOK_KEY' } });
    expect(await s.handle(row, signal)).toEqual({ kind: 'sent' });
    const got = received[0]!;
    expect(got.headers['x-dozor-delivery']).toBe('dozor-99');
    const body = JSON.parse(got.body) as { incident: { number: number } };
    expect(body.incident.number).toBe(3);
    const canonical = webhookCanonicalString({ timestampSec: Math.floor(NOW / 1000), deliveryId: 'dozor-99', body: got.body });
    expect(canonical.ok).toBe(true);
    const verified = verifyWebhook({
      header: got.headers['x-dozor-signature'],
      canonical: canonical.ok ? canonical.canonical : '',
      secrets: [new Secret(SECRET)],
      nowSec: Math.floor(NOW / 1000),
      toleranceSec: 300,
    });
    expect(verified).toBe(true);
    // the same delivery with another secret does not verify
    expect(verifyWebhook({ header: got.headers['x-dozor-signature'], canonical: canonical.ok ? canonical.canonical : '', secrets: [new Secret(`${SECRET}x`)], nowSec: Math.floor(NOW / 1000), toleranceSec: 300 })).toBe(false);
  });

  it('the event of the delivery is the X-Dozor-Event header and the body event, also escalation_invalid', async () => {
    received.length = 0;
    status = 200;
    const { sender: s } = sender(null);
    const message = row.message;
    if (message.kind !== 'delivery') throw new Error('expected a delivery row');
    await s.handle({ ...row, message: { kind: 'delivery', payload: { ...message.payload, event: 'escalation_invalid' } } }, signal);
    expect(received[0]?.headers['x-dozor-event']).toBe('escalation_invalid');
    expect((JSON.parse(received[0]?.body ?? '{}') as { event: string }).event).toBe('escalation_invalid');
  });

  it('a channel without a secret is sent unsigned', async () => {
    received.length = 0;
    const { sender: s } = sender(null);
    expect(await s.handle(row, signal)).toEqual({ kind: 'sent' });
    expect(received[0]?.headers['x-dozor-signature']).toBeUndefined();
  });

  it('a named secret that is unusable is checked before use: never sent unsigned, failed and logged', async () => {
    received.length = 0;
    for (const [value, reason] of [
      ['zqv', 'secret_too_short'],
      [null, 'secret_missing'],
    ] as const) {
      const { sender: s, logger } = sender(value, { hmac_secret: { secret: 'HOOK_KEY' } });
      expect(await s.handle(row, signal)).toEqual({ kind: 'failed', reason });
      expect(logger.events()).toContain('notifier.webhook_secret_unusable');
      // the value of the secret is never logged
      expect(JSON.stringify(logger.lines)).not.toContain('zqv');
    }
    expect(received).toEqual([]);
  });

  it('a request timeout beyond the webhook bound is refused at construction', () => {
    const http = publicOnly({});
    expect(() => new WebhookSender({ app: fakeTenant(fakeQuery(() => NOW).query), logger: memoryLogger(), http: { ...http, timeoutMs: 15_001 }, keyring })).toThrow(RangeError);
    expect(() => new WebhookSender({ app: fakeTenant(fakeQuery(() => NOW).query), logger: memoryLogger(), http: { ...http, timeoutMs: 0 }, keyring })).toThrow(RangeError);
  });

  it('a 503 with Retry-After is retried after that delay', async () => {
    status = 503;
    const { sender: s } = sender(null);
    expect(await s.handle(row, signal)).toEqual({ kind: 'retry', reason: 'webhook.status_503', retryAfterMs: 7000 });
    status = 200;
  });
});

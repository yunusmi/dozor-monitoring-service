// `POST /channels/{id}/test`: one test message, sent from the API outside the transaction of the request (app/probe-steps.ts, T-202:
// step 1 reads the channel and its secret, step 2 sends with no transaction and no connection held, settle `none`). The answer is
// `{ok, error}`: `ok: false` is a failed delivery, not a failed request (web G4). `error` is one fixed sentence of this file, never a
// text, an address or a status of the target.
//
// What a test does per type (INTERIM, see README.md):
//  - webhook: one POST, SSRF-safe with the HTTP checker of @dozor/checkers (public addresses only, https on 443, no redirects, the name
//    resolved through the public resolvers of the cloud, never the resolver of the API machine, and checked on every DNS answer,
//    Dozor's own addresses refused: CLOUD_PROBE_RESOLVERS, CLOUD_PROBE_DENY_CIDRS, T-203/T-355), headers `X-Dozor-Event: test`, `X-Dozor-Delivery: dozor-test-<uuid>` and, with a secret, the
//    signature of the worker's scheme over an EMPTY body (the checker sends no body). 2xx is ok.
//  - telegram: a company bot gets its webhook registered (TelegramBots, telegram.ts); a registration that fails answers why
//    (`telegramRegisterError`: the token refused, Telegram unreachable); a test message itself waits for T-311.
//  - email, push: the senders live in the worker (T-052, T-054); the API cannot send them yet (T-311): `ok: false` with that reason.
import { randomUUID } from 'node:crypto';
import { webhookCanonicalString } from '@dozor/core/notify';
import { signWebhook } from '@dozor/crypto/hmac';
import type { Secret as Hidden } from '@dozor/crypto/redact';
import {
  cloudDnsTransport,
  createNetworkPolicy,
  type Dialer,
  type DnsTransport,
  type HttpCheckOptions,
  MAX_HEADER_CHARS,
  nodeDialer,
  nodeDnsTransport,
  type ProbeEnv,
  runHttpCheck,
  systemClock,
} from '@dozor/checkers/cloud';
import type { ProbeCaps } from '../../app/index.ts';
import { cloudProbeSettings } from '../checks/probe.ts';
import type { RegisterFailure } from './telegram.ts';

export type TestRequest =
  | { readonly type: 'webhook'; readonly url: string; readonly secret: Hidden<string> | null }
  | { readonly type: 'telegram' | 'email' | 'push'; readonly channelId: string };

export interface TestResult {
  readonly ok: boolean;
  readonly error: string | null;
}

export interface ChannelTester {
  /** Must end within its own time-out and stop when `signal` aborts. Never throws for a failure of the target. */
  test(request: TestRequest, signal: AbortSignal): Promise<TestResult>;
}

/** PLACEHOLDER (not in the spec, BUSINESS_LOGIC 13 asks for a rate limit of test requests): one test per caller at once. */
export const TEST_TIMEOUT_MS = 10_000;
export const TEST_CAPS: ProbeCaps = Object.freeze({ name: 'channels.test', perProcess: 4, perCompany: 2, perCaller: 1, timeoutMs: TEST_TIMEOUT_MS + 1_000 });

export const TEST_ERRORS = Object.freeze({
  refused: 'the address of the webhook is not allowed for a test (https on port 443 to a public address only)',
  unreachable: 'the webhook did not answer',
  status: 'the webhook answered with a status other than 2xx',
  unsupported: 'a test of this channel type is not available yet',
  /** Q-114 (open): nothing proves the chat belongs to the company, so the shared Dozor bot never posts a test to it. */
  sharedBot: 'a test through the shared Dozor bot waits until the chat is confirmed as the company own',
  timedOut: 'the test took too long',
  secret: 'the secret of the channel cannot be used',
  /** A company bot: Telegram answered setWebhook with a refusal (4xx, `ok: false`), or the token is not of the BotFather form. */
  botRefused: 'Telegram refused the bot token of the channel: check the token in its secret',
  /** A company bot: Telegram did not answer setWebhook, answered 5xx, or the connection failed. */
  botUnreachable: 'Telegram could not be reached to register the webhook of the bot',
});

/** The answer of a company bot's test whose webhook was not registered (telegram.ts RegisterResult): the reason, never the token. */
export function telegramRegisterError(reason: RegisterFailure): TestResult {
  switch (reason) {
    case 'refused':
      return { ok: false, error: TEST_ERRORS.botRefused };
    case 'unreachable':
      return { ok: false, error: TEST_ERRORS.botUnreachable };
    case 'not_configured':
      // the registrar of this server registers nothing (telegram.ts pendingTelegramBots): a test of a company bot is not available here
      return { ok: false, error: TEST_ERRORS.unsupported };
    default:
      // a reason this file does not know: still a failed test, never `ok`
      return { ok: false, error: TEST_ERRORS.botUnreachable };
  }
}

const WEBHOOK_OPTIONS: Omit<HttpCheckOptions, 'timeoutMs'> = {
  rules: { statusForms: 'single_list_class', looseTextEquality: false, jsonPathWithoutEquals: 'reject', maxMsBound: 'inclusive' },
  redirects: { mode: 'none' },
  body: { maxBytes: 4096, maxDecodedBytes: 4096, onExceeded: 'truncate' },
  previewMaxChars: 0,
  latencyEnds: 'headers',
  userAgent: 'Dozor-Webhook/1',
  maxHeaderChars: MAX_HEADER_CHARS,
  minTlsVersion: 'TLSv1.2',
  url: { via: 'cloud' },
};

/** Base and path of a URL for the checker; null when it cannot be split (the checker would refuse it anyway). */
export function splitUrl(url: string): { baseUrl: string; path: string } | null {
  try {
    const parsed = new URL(url);
    if (parsed.hash !== '') return null;
    return { baseUrl: parsed.origin, path: `${parsed.pathname}${parsed.search}` };
  } catch {
    return null;
  }
}

/** The headers of a webhook test: the same names as a delivery of the worker (notifier README §3), the signature over an empty body. */
export function testHeaders(secret: Hidden<string> | null, nowMs: number, deliveryId: string): { name: string; value: string; secret: boolean; secretValue?: string }[] {
  const headers: { name: string; value: string; secret: boolean; secretValue?: string }[] = [
    { name: 'X-Dozor-Event', value: 'test', secret: false },
    { name: 'X-Dozor-Delivery', value: deliveryId, secret: false },
  ];
  if (secret !== null) {
    const canonical = webhookCanonicalString({ timestampSec: Math.floor(nowMs / 1000), deliveryId, body: '' });
    if (!canonical.ok) throw new RangeError('the test delivery cannot be signed');
    const signature = signWebhook(canonical.canonical, [secret]);
    headers.push({ name: 'X-Dozor-Signature', value: signature, secret: true });
  }
  return headers;
}

/** What a tester reaches the outside with; the running API gives none (the cloud probe settings of the process, real sockets). */
export interface TesterNetwork {
  /** The environment of the cloud probe settings (cloudProbeSettings of checks/probe.ts); default process.env. */
  readonly env?: Readonly<Record<string, string | undefined>>;
  /** What the public resolvers are asked over (default the c-ares transport of the checkers); tests give a fake. */
  readonly direct?: DnsTransport;
  readonly dialer?: Dialer;
}

export class ProductionChannelTester implements ChannelTester {
  readonly #env: ProbeEnv;

  constructor(network: TesterNetwork = {}) {
    // NODE_ENV=production without CLOUD_PROBE_DENY_CIDRS does not start (as the test runs of checks/probe.ts)
    const cloud = cloudProbeSettings(network.env ?? process.env);
    this.#env = Object.freeze<ProbeEnv>({
      clock: systemClock,
      // names go to the public resolvers, never to the resolver of the API machine
      dns: cloudDnsTransport(cloud, network.direct ?? nodeDnsTransport),
      dialer: network.dialer ?? nodeDialer,
      policy: createNetworkPolicy({ addresses: { kind: 'public_only' }, denyCidrs: [...cloud.denyCidrs], ports: [443] }),
      families: [4, 6],
      hideForbiddenNames: true,
      trust: { kind: 'system' },
    });
  }

  async test(request: TestRequest, signal: AbortSignal): Promise<TestResult> {
    if (request.type !== 'webhook') return { ok: false, error: TEST_ERRORS.unsupported };
    const split = splitUrl(request.url);
    if (split === null) return { ok: false, error: TEST_ERRORS.refused };
    let headers;
    try {
      headers = testHeaders(request.secret, Date.now(), `dozor-test-${randomUUID()}`);
    } catch {
      return { ok: false, error: TEST_ERRORS.secret };
    }
    const result = await runHttpCheck(
      this.#env,
      { ...split, method: 'POST', headers, expect: { status: '2xx' } },
      { ...WEBHOOK_OPTIONS, timeoutMs: TEST_TIMEOUT_MS, signal: AbortSignal.any([signal, AbortSignal.timeout(TEST_TIMEOUT_MS)]) },
    );
    return webhookResult(result.kind, result.kind === 'response' ? result.status : null);
  }
}

/** The answer of a webhook test from what the checker gave: nothing of the target but the class of the outcome. */
export function webhookResult(kind: string, status: number | null): TestResult {
  if (kind === 'response' && status !== null) return status >= 200 && status < 300 ? { ok: true, error: null } : { ok: false, error: TEST_ERRORS.status };
  if (kind === 'refused') return { ok: false, error: TEST_ERRORS.refused };
  return { ok: false, error: TEST_ERRORS.unreachable };
}

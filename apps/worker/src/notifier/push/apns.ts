// Apple Push Notification service over HTTP/2 with token-based authentication (a provider JWT signed with ES256 from the .p8 key).
// One request per device: POST /3/device/<device token>, headers apns-topic (bundle id), apns-push-type alert, apns-priority,
// apns-expiration (the push is useless after its action token expires), apns-collapse-id (the newest push of an incident replaces
// older ones on the device).
// Answers (developer.apple.com, "Handling notification responses from APNs"):
//   200                                    sent
//   410 (Unregistered, ExpiredToken)       device_invalid: the token is no longer valid for the topic (the device is removed)
//   403 ExpiredProviderToken               retry, with a new provider token
//   429, 500, 503, network errors          retry (Retry-After honoured when present)
//   any other answer                       failed (configuration or payload: DeviceTokenNotForTopic, InvalidProviderToken, ...)
// Only 410 removes a device. BadDeviceToken (400) is failed, never a removal: Apple also answers it when APNS_ENVIRONMENT does not match
// the environment of the token (a sandbox token sent to production), so one misconfiguration would remove every iOS device. Likewise
// DeviceTokenNotForTopic (a wrong APNS_BUNDLE_ID). Both are logged by their reason code (notifier.push_device_failed).
import { retryAfterMs } from '../webhook/http.ts';
import type { ApnsProviderToken } from './jwt.ts';
import type { ApnsMessage } from './payload.ts';
import { type HttpAnswer, type ProviderResult, reasonCode } from './provider.ts';

export const APNS_ORIGINS = { production: 'https://api.push.apple.com', sandbox: 'https://api.sandbox.push.apple.com' } as const;
export type ApnsEnvironment = keyof typeof APNS_ORIGINS;

/**
 * HTTP/2 to the APNs origin; `http2.ts` has the real one, tests a fake. Throws on a network failure, an abort of `signal` or its own
 * time limit: the transport bounds every request itself, so it can tell a dead session (its limit) from a caller giving up (`signal`).
 */
export interface ApnsTransport {
  post(path: string, headers: Readonly<Record<string, string>>, body: string, signal: AbortSignal): Promise<HttpAnswer>;
  close(): Promise<void>;
}

/** A device token of APNs is hex; anything else never goes into a path. */
const DEVICE_TOKEN = /^[0-9A-Fa-f]{16,200}$/;
const COLLAPSE_ID = /^[0-9a-f-]{1,64}$/;

export function apnsOutcome(answer: HttpAnswer, nowMs: number): ProviderResult {
  const { status } = answer;
  if (status === 200) return { kind: 'sent' };
  let reason = 'other';
  try {
    const parsed: unknown = JSON.parse(answer.body);
    if (typeof parsed === 'object' && parsed !== null) reason = reasonCode(Reflect.get(parsed, 'reason'));
  } catch {
    // an answer without a JSON body keeps the reason `other`
  }
  const code = `apns.${status}_${reason}`;
  if (status === 410) return { kind: 'device_invalid', reason: code };
  if (status === 403 && reason === 'ExpiredProviderToken') return { kind: 'retry', reason: code };
  if (status === 429 || status === 500 || status === 503) {
    const after = retryAfterMs(answer.headers['retry-after'], nowMs);
    return after === null ? { kind: 'retry', reason: code } : { kind: 'retry', reason: code, retryAfterMs: after };
  }
  return { kind: 'failed', reason: code };
}

export interface ApnsSendOptions {
  /** apns-expiration: after this the push is not delivered any more. */
  readonly expiresAtMs: number;
  /** The incident id: the newest push of an incident replaces older ones. */
  readonly collapseId: string | null;
}

export interface ApnsClientOptions {
  readonly transport: ApnsTransport;
  readonly token: ApnsProviderToken;
  /** apns-topic: the bundle id of the iOS app. */
  readonly topic: string;
  readonly now?: () => number;
}

export class ApnsClient {
  readonly #o: ApnsClientOptions;

  constructor(options: ApnsClientOptions) {
    this.#o = options;
  }

  async send(deviceToken: string, message: ApnsMessage, options: ApnsSendOptions, signal: AbortSignal): Promise<ProviderResult> {
    if (!DEVICE_TOKEN.test(deviceToken)) return { kind: 'device_invalid', reason: 'apns.malformed_device_token' };
    const now = this.#o.now ?? Date.now;
    const headers: Record<string, string> = {
      authorization: `bearer ${this.#o.token.get(now())}`,
      'apns-topic': this.#o.topic,
      'apns-push-type': 'alert',
      'apns-priority': String(message.priority),
      'apns-expiration': String(Math.max(0, Math.floor(options.expiresAtMs / 1000))),
      'content-type': 'application/json',
    };
    if (options.collapseId !== null && COLLAPSE_ID.test(options.collapseId)) headers['apns-collapse-id'] = options.collapseId;
    let answer: HttpAnswer;
    try {
      answer = await this.#o.transport.post(`/3/device/${deviceToken}`, headers, JSON.stringify(message.payload), signal);
    } catch {
      return { kind: 'retry', reason: signal.aborted ? 'apns.aborted' : 'apns.network' };
    }
    const result = apnsOutcome(answer, now());
    if (result.kind === 'retry' && result.reason === 'apns.403_ExpiredProviderToken') this.#o.token.invalidate();
    return result;
  }

  close(): Promise<void> {
    return this.#o.transport.close();
  }
}

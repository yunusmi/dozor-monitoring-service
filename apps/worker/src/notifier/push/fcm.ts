// Firebase Cloud Messaging, HTTP v1 API, authorised by an OAuth 2.0 access token of a service account (JWT bearer grant, RFC 7523):
// the assertion is signed with RS256 from the private key of the service account (node:crypto), exchanged at Google's token endpoint
// and kept until shortly before it expires. One request per device: POST /v1/projects/<project>/messages:send with a DATA message.
// Answers (firebase.google.com, "FCM error codes"):
//   200                                   sent
//   UNREGISTERED (any status, 404 as a rule) device_invalid: the app was uninstalled or the token was replaced; any other 404 fails
//   401                                    retry with a new access token
//   429 QUOTA_EXCEEDED, 500, 503, network  retry (Retry-After honoured)
//   any other answer                       failed (INVALID_ARGUMENT, SENDER_ID_MISMATCH, ...)
// INVALID_ARGUMENT is NOT taken as an invalid device: a bad payload of ours would otherwise remove every Android device.
import type { KeyObject } from 'node:crypto';
import { retryAfterMs } from '../webhook/http.ts';
import { signRs256 } from './jwt.ts';
import type { FcmMessage } from './payload.ts';
import { type HttpAnswer, MAX_ANSWER_BYTES, type ProviderResult, PUSH_REQUEST_TIMEOUT_MS, reasonCode, within } from './provider.ts';

export const FCM_ORIGIN = 'https://fcm.googleapis.com';
/** The only token endpoint an assertion is ever sent to. */
export const GOOGLE_TOKEN_URI = 'https://oauth2.googleapis.com/token';
export const FCM_SCOPE = 'https://www.googleapis.com/auth/firebase.messaging';
/** An access token is used until this long before it expires. */
const ACCESS_TOKEN_MARGIN_MS = 5 * 60_000;
/** A registration token of FCM: url-safe characters only (it goes into a JSON body, never a path, but is bounded all the same). */
const REGISTRATION_TOKEN = /^[A-Za-z0-9_:\-.]{20,4096}$/;

/** What FCM needs of `fetch` (the global one fits). Throws on a network failure or an abort. */
export type FetchLike = (
  url: string,
  init: { readonly method: 'POST'; readonly headers: Readonly<Record<string, string>>; readonly body: string; readonly signal: AbortSignal },
) => Promise<{ readonly status: number; readonly headers: { get(name: string): string | null }; text(): Promise<string> }>;

export interface ServiceAccount {
  readonly projectId: string;
  readonly clientEmail: string;
  readonly privateKeyId: string | null;
  readonly key: KeyObject;
}

async function answerOf(response: Awaited<ReturnType<FetchLike>>): Promise<HttpAnswer> {
  const body = await response.text();
  return {
    status: response.status,
    headers: { 'retry-after': response.headers.get('retry-after') ?? undefined },
    body: body.length > MAX_ANSWER_BYTES ? body.slice(0, MAX_ANSWER_BYTES) : body,
  };
}

/** The error code of FCM in an answer: the errorCode of the FcmError detail, else the status of the Google error. */
export function fcmErrorCode(body: string): string {
  try {
    const parsed: unknown = JSON.parse(body);
    const error: unknown = typeof parsed === 'object' && parsed !== null ? Reflect.get(parsed, 'error') : undefined;
    if (typeof error !== 'object' || error === null) return 'other';
    const details: unknown = Reflect.get(error, 'details');
    if (Array.isArray(details)) {
      for (const detail of details) {
        const code: unknown = typeof detail === 'object' && detail !== null ? Reflect.get(detail, 'errorCode') : undefined;
        if (typeof code === 'string') return reasonCode(code);
      }
    }
    return reasonCode(Reflect.get(error, 'status'));
  } catch {
    return 'other';
  }
}

export function fcmOutcome(answer: HttpAnswer, nowMs: number): ProviderResult {
  const { status } = answer;
  if (status >= 200 && status < 300) return { kind: 'sent' };
  const code = fcmErrorCode(answer.body);
  const reason = `fcm.${status}_${code}`;
  if (code === 'UNREGISTERED') return { kind: 'device_invalid', reason };
  if (status === 401) return { kind: 'retry', reason };
  if (status === 429 || status === 500 || status === 503) {
    const after = retryAfterMs(answer.headers['retry-after'], nowMs);
    return after === null ? { kind: 'retry', reason } : { kind: 'retry', reason, retryAfterMs: after };
  }
  return { kind: 'failed', reason };
}

/** `shared`, or a rejection as soon as `signal` aborts (the shared work goes on for the other callers). */
function untilAborted<T>(shared: Promise<T>, signal: AbortSignal): Promise<T> {
  if (signal.aborted) return Promise.reject(new FcmAuthError('aborted'));
  return new Promise<T>((resolve, reject) => {
    const onAbort = (): void => reject(new FcmAuthError('aborted'));
    signal.addEventListener('abort', onAbort, { once: true });
    shared.then(
      (value) => {
        signal.removeEventListener('abort', onAbort);
        resolve(value);
      },
      (error: unknown) => {
        signal.removeEventListener('abort', onAbort);
        reject(error instanceof Error ? error : new FcmAuthError('other'));
      },
    );
  });
}

export class FcmAuthError extends Error {
  override readonly name = 'FcmAuthError';
  constructor(readonly reason: string) {
    super(`fcm access token: ${reason}`);
  }
}

/** The access token of the service account, shared by every send; one exchange at a time. */
export class FcmAccessToken {
  readonly #account: ServiceAccount;
  readonly #fetch: FetchLike;
  readonly #now: () => number;
  #token: { readonly value: string; readonly untilMs: number } | null = null;
  #pending: Promise<string> | null = null;

  constructor(account: ServiceAccount, fetch: FetchLike, now: () => number = Date.now) {
    this.#account = account;
    this.#fetch = fetch;
    this.#now = now;
  }

  /** The assertion of the JWT bearer grant (exported for the test of its signature). */
  assertion(nowMs: number): string {
    const iat = Math.floor(nowMs / 1000);
    const header = this.#account.privateKeyId === null ? {} : { kid: this.#account.privateKeyId };
    return signRs256(header, { iss: this.#account.clientEmail, scope: FCM_SCOPE, aud: GOOGLE_TOKEN_URI, iat, exp: iat + 3600 }, this.#account.key);
  }

  /**
   * The access token. One exchange at a time, shared by every caller; the exchange is bounded by its OWN timeout, never by the signal
   * of the caller that started it, so one caller giving up does not fail the others. Each caller stops waiting on its own signal.
   */
  async get(signal: AbortSignal): Promise<string> {
    const held = this.#token;
    if (held !== null && this.#now() < held.untilMs) return held.value;
    // A caller that has already given up starts nothing.
    if (signal.aborted) throw new FcmAuthError('aborted');
    if (this.#pending === null) {
      const pending = this.#exchange(AbortSignal.timeout(PUSH_REQUEST_TIMEOUT_MS)).finally(() => {
        this.#pending = null;
      });
      // Every caller may have stopped waiting (untilAborted): a failed exchange nobody waits for must never be an unhandled
      // rejection, which would end the process. Each waiter still gets the failure through its own handler.
      pending.catch(() => undefined);
      this.#pending = pending;
    }
    return untilAborted(this.#pending, signal);
  }

  invalidate(): void {
    this.#token = null;
  }

  async #exchange(signal: AbortSignal): Promise<string> {
    const now = this.#now();
    const body = new URLSearchParams({ grant_type: 'urn:ietf:params:oauth:grant-type:jwt-bearer', assertion: this.assertion(now) }).toString();
    let answer: HttpAnswer;
    try {
      answer = await answerOf(
        await this.#fetch(GOOGLE_TOKEN_URI, {
          method: 'POST',
          headers: { 'content-type': 'application/x-www-form-urlencoded' },
          body,
          signal,
        }),
      );
    } catch {
      throw new FcmAuthError('network');
    }
    if (answer.status !== 200) {
      let code = 'other';
      try {
        const parsed: unknown = JSON.parse(answer.body);
        if (typeof parsed === 'object' && parsed !== null) code = reasonCode(Reflect.get(parsed, 'error'));
      } catch {
        // keeps `other`
      }
      throw new FcmAuthError(`status_${answer.status}_${code}`);
    }
    let value: unknown;
    let expiresIn: unknown;
    try {
      const parsed: unknown = JSON.parse(answer.body);
      value = typeof parsed === 'object' && parsed !== null ? Reflect.get(parsed, 'access_token') : undefined;
      expiresIn = typeof parsed === 'object' && parsed !== null ? Reflect.get(parsed, 'expires_in') : undefined;
    } catch {
      throw new FcmAuthError('unreadable');
    }
    if (typeof value !== 'string' || !/^[\x21-\x7e]{1,4096}$/.test(value)) throw new FcmAuthError('unreadable');
    const lifetimeMs = typeof expiresIn === 'number' && Number.isFinite(expiresIn) && expiresIn > 0 ? Math.min(expiresIn, 3600) * 1000 : 3_600_000;
    this.#token = { value, untilMs: now + Math.max(0, lifetimeMs - ACCESS_TOKEN_MARGIN_MS) };
    return value;
  }
}

export interface FcmClientOptions {
  readonly account: ServiceAccount;
  readonly fetch: FetchLike;
  readonly now?: () => number;
  readonly timeoutMs?: number;
}

export interface FcmSendOptions {
  /** android.ttl: after this the message is not delivered any more. */
  readonly ttlMs: number;
  /** android.collapse_key: the newest message of an incident replaces older undelivered ones. */
  readonly collapseKey: string | null;
}

export class FcmClient {
  readonly #o: FcmClientOptions;
  readonly #token: FcmAccessToken;
  readonly #url: string;

  constructor(options: FcmClientOptions) {
    this.#o = options;
    this.#token = new FcmAccessToken(options.account, options.fetch, options.now);
    this.#url = `${FCM_ORIGIN}/v1/projects/${encodeURIComponent(options.account.projectId)}/messages:send`;
  }

  async send(registrationToken: string, message: FcmMessage, options: FcmSendOptions, signal: AbortSignal): Promise<ProviderResult> {
    if (!REGISTRATION_TOKEN.test(registrationToken)) return { kind: 'device_invalid', reason: 'fcm.malformed_device_token' };
    const now = this.#o.now ?? Date.now;
    let access: string;
    try {
      access = await this.#token.get(signal);
    } catch (error) {
      return { kind: 'retry', reason: error instanceof FcmAuthError ? `fcm.auth_${error.reason}` : 'fcm.auth' };
    }
    const ttlS = Math.max(0, Math.floor(options.ttlMs / 1000));
    const body = JSON.stringify({
      message: {
        token: registrationToken,
        data: message.data,
        android: { priority: message.priority, ttl: `${ttlS}s`, ...(options.collapseKey === null ? {} : { collapse_key: options.collapseKey }) },
      },
    });
    let answer: HttpAnswer;
    try {
      answer = await answerOf(
        await this.#o.fetch(this.#url, {
          method: 'POST',
          headers: { authorization: `Bearer ${access}`, 'content-type': 'application/json; charset=utf-8' },
          body,
          signal: within(signal, this.#o.timeoutMs ?? PUSH_REQUEST_TIMEOUT_MS),
        }),
      );
    } catch {
      return { kind: 'retry', reason: signal.aborted ? 'fcm.aborted' : 'fcm.network' };
    }
    const result = fcmOutcome(answer, now());
    if (answer.status === 401) this.#token.invalidate();
    return result;
  }
}

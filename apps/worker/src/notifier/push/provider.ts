// What one send to one device ended with, for both providers. `device_invalid` is the provider saying the device token will never work
// again (APNs 410 or BadDeviceToken, FCM UNREGISTERED): the device is removed, and that device is not tried again.
export type ProviderResult =
  | { readonly kind: 'sent' }
  | { readonly kind: 'retry'; readonly reason: string; readonly retryAfterMs?: number }
  | { readonly kind: 'failed'; readonly reason: string }
  | { readonly kind: 'device_invalid'; readonly reason: string };

/** The answer of an HTTP request, as the providers need it. */
export interface HttpAnswer {
  readonly status: number;
  /** Lower-case names. */
  readonly headers: Readonly<Record<string, string | undefined>>;
  readonly body: string;
}

/** One request of a provider takes at most this long (connection, TLS, answer). */
export const PUSH_REQUEST_TIMEOUT_MS = 15_000;
/** At most this much of an answer is read: error answers of both providers are a few hundred bytes. */
export const MAX_ANSWER_BYTES = 64 * 1024;

/** A reason code of a provider made safe for a log line: letters, digits and `_` only, bounded; anything else is `other`. */
export function reasonCode(value: unknown): string {
  return typeof value === 'string' && /^[A-Za-z0-9_]{1,64}$/.test(value) ? value : 'other';
}

/** A signal that aborts with `signal` or after `timeoutMs`. */
export function within(signal: AbortSignal, timeoutMs: number): AbortSignal {
  return AbortSignal.any([signal, AbortSignal.timeout(timeoutMs)]);
}

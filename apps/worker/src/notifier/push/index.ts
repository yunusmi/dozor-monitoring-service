// The push channel for the composition (worker.ts, config.ts): the configuration from the env, the start log line and the sender with
// its provider clients. Everything the composition needs is exported here; see README.md for the lines to add there.
import type { Logger } from '../../logger.ts';
import { APNS_ORIGINS, ApnsClient, type ApnsTransport } from './apns.ts';
import { type PushConfig, pushEnabled, pushStartFields } from './config.ts';
import { FcmClient, type FetchLike } from './fcm.ts';
import { Http2Transport } from './http2.ts';
import { ApnsProviderToken } from './jwt.ts';
import { PushSender, type PushTenantRunner } from './sender.ts';

export { type PushConfig, PushConfigError, pushConfigFromEnv, pushEnabled } from './config.ts';
export { ACK_TOKEN_TTL_MS, PushSender } from './sender.ts';

export interface PushDeps {
  readonly app: PushTenantRunner;
  readonly logger: Logger;
  /** Default: the global fetch. */
  readonly fetch?: FetchLike;
  /** Default: HTTP/2 to the APNs origin of the configuration. */
  readonly apnsTransport?: ApnsTransport;
}

export interface PushChannel {
  readonly sender: PushSender;
  /** Closes the HTTP/2 session of APNs. */
  close(): Promise<void>;
}

/**
 * One line at start: `notifier.push` with the providers that are on, or `notifier.push_off` (warn) naming the variables that would
 * turn the channel on. Never a key or an id of an account.
 */
export function logPushStart(config: PushConfig, logger: Logger): void {
  if (pushEnabled(config)) logger.info('notifier.push', pushStartFields(config));
  else logger.warn('notifier.push_off', { ...pushStartFields(config), reason: 'no push credentials: push deliveries wait for an instance that has them, then expire' });
}

/**
 * The sender of this instance, or null when no provider is configured (push deliveries then wait for another instance, no attempt
 * counted). Instances may differ in their providers: a sender without the provider of any device of a member retries the row
 * (sender.ts), so an instance that has it can take the next attempt.
 */
export function createPushChannel(config: PushConfig, deps: PushDeps): PushChannel | null {
  if (!pushEnabled(config)) return null;
  const apns =
    config.apns === null
      ? null
      : new ApnsClient({
          transport: deps.apnsTransport ?? new Http2Transport(APNS_ORIGINS[config.apns.environment]),
          token: new ApnsProviderToken({ key: config.apns.key, keyId: config.apns.keyId, teamId: config.apns.teamId }),
          topic: config.apns.topic,
        });
  const fetch: FetchLike = deps.fetch ?? ((url, init) => globalThis.fetch(url, { ...init, redirect: 'error' }));
  const fcm = config.fcm === null ? null : new FcmClient({ account: config.fcm.account, fetch });
  const sender = new PushSender({ app: deps.app, logger: deps.logger, apns, fcm });
  return {
    sender,
    close: async () => {
      await apns?.close();
    },
  };
}

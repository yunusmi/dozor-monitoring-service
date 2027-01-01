// Configuration of the worker process from the environment. Messages name the variable and the problem, never a part of the value.
//
//   DATABASE_URL         dozor_app: the result writer (scope of one company)
//   DATABASE_SYSTEM_URL  dozor_system: the scheduler (claims due rows of all companies)
//   AMQP_URL             RabbitMQ
//   REDIS_URL            Redis: run claims
//   WORKER_LOCATIONS     cloud locations this worker runs, comma separated (fra, hel, msk); empty = no runs
//   CLOUD_LOCATIONS      (T-546, DZ-30) cloud locations of the whole installation that have a probe, comma separated, or `none` (agents
//                        only). A round never waits for another location and the scheduler publishes no run for it, so a check that
//                        still lists one (hel, msk) is judged by the working ones without a change of its data. WORKER_LOCATIONS must be
//                        inside it. Unset or empty: WORKER_LOCATIONS of this process, or every known region when it runs none (the
//                        behaviour before T-546). A single-server installation needs nothing; with several workers set the same value
//                        on every one of them (the round of a check is created by whichever worker stores its first result); a
//                        worker with the scheduler and a derived list logs worker.cloud_locations_derived once at every start.
//   WORKER_SCHEDULER     'on' (default) or 'off'
//   WORKER_PREFETCH      unacknowledged runs per location, 1..256, default 16 (capped by the runner's threads, see worker.ts)
//   ENCRYPTION_KEY       the keyring of the API (packages/crypto keyring): the check runner decrypts the secrets a check references,
//                        the webhook sender the HMAC secrets of webhook channels, the invite mail the token of an invite (T-251),
//                        the Telegram sender the tokens of company bots (T-300).
//                        Required when WORKER_LOCATIONS is set, NOTIFIER_WEBHOOK=on, NOTIFIER_EMAIL=on or NOTIFIER_TELEGRAM=on; checked whenever it is set
//                        (a typo never waits for the first run).
//
// The cloud probe (T-203, T-355; read by cloudProbeSettings of @dozor/checkers/cloud, the same names and rules as the API, see
// checks/README.md). Everything this worker resolves for a customer (cloud checks, the domain proof look-up, webhook deliveries) goes
// through these resolvers and never reaches these networks.
//   CLOUD_PROBE_DENY_CIDRS   networks of Dozor itself never reached although public (its public and load-balancer addresses, a NAT64
//                            prefix of its network), comma separated CIDRs; REQUIRED when NODE_ENV=production (the worker does not
//                            start without it); added to DOMAIN_REVERIFY_DENY_CIDRS and NOTIFIER_WEBHOOK_DENY_CIDRS
//   CLOUD_PROBE_RESOLVERS    the public resolvers (`ip`, `ip:port`, `[ipv6]:port`), at most 4, tried in order; each public and outside
//                            CLOUD_PROBE_DENY_CIDRS; unset: 1.1.1.1 and 1.0.0.1. Never the resolver of the machine
//
// The janitor (T-058, wired by T-260; jobs/janitor) runs with the scheduler (WORKER_SCHEDULER=on). It needs no leader: every statement
// locks its rows (SKIP LOCKED, heartbeat_runs waits one bounded statement), so janitors on several workers, which walk the same
// companies (they do not split the work), never do a thing twice.
// Both are read and checked whenever they are set, also with WORKER_SCHEDULER=off (a typo never waits for the next deploy).
//   JANITOR_HEARTBEAT_RUNS_DAYS   INTERIM Q-120 (open)  days heartbeat_runs are kept, 1..3650, default 30 (as the raw check results,
//                                 Q-62); the newest signal of each event per check and open starts are kept whatever the window
//   JANITOR_COMPANIES_PER_TICK    companies one list statement of the janitor reads (a page), 1..10000, default 100. How many a
//                                 tick (60 s) visits is bounded by its time budget (30 s, jobs/janitor), not by this
//
// The re-verification of confirmed domains (T-277, domains/README.md) runs with the scheduler (WORKER_SCHEDULER=on); no leader (row
// locks SKIP LOCKED, compare-and-set on the stamp). Read and checked whenever set, also with WORKER_SCHEDULER=off.
//   DOMAIN_REVERIFY_INTERVAL_HOURS  INTERIM (open, not in the spec)  a confirmed domain is looked at again after this many hours,
//                                   1..720, default 6
//   DOMAIN_REVERIFY_GRACE_HOURS     INTERIM (open, not in the spec)  a proof definitely gone this many hours (still gone at a later look)
//                                   releases the confirmation and the status page claim, 0..2160, default 72
//   DOMAIN_REVERIFY_DENY_CIDRS      networks the file look-up never connects to, comma separated, added to the deny list of the cloud
//                                   checks (CLOUD_POLICY) and CLOUD_PROBE_DENY_CIDRS (PROVISIONAL Q-24); public only anyway
//
// The notifier (T-052, wired by T-221): the outbox relay and the delivery consumer with the senders of this instance.
//   WORKER_NOTIFIER      'on' or 'off', required (no default): this process runs the relay and the delivery consumer; at least one
//                        worker of a deployment must run with it on, otherwise nothing is delivered
//   NOTIFIER_EMAIL       'on' or 'off', required with WORKER_NOTIFIER=on: this instance sends email deliveries (then SMTP_* is required)
//   NOTIFIER_WEBHOOK     'on' or 'off', required with WORKER_NOTIFIER=on: this instance sends webhook deliveries (then ENCRYPTION_KEY
//                        is required)
//   SMTP_HOST            mail server, a host name or an IP address
//   SMTP_PORT            1..65535
//   SMTP_TLS             'tls' (TLS from the first byte), 'starttls' (STARTTLS demanded) or 'plain-loopback' (no TLS, loopback IP only)
//   SMTP_USER            with SMTP_PASSWORD, both or neither; the password never appears in an error or a log
//   SMTP_PASSWORD
//   SMTP_FROM            the sender address, one plain mailbox
//   NOTIFIER_MESSAGE_ID_DOMAIN  the domain of the Message-IDs (`<dozor-<outbox id>@domain>`), a host name with at least two labels
//   SMTP_CLIENT_NAME     the EHLO name (default NOTIFIER_MESSAGE_ID_DOMAIN)
//   NOTIFIER_WEBHOOK_SCHEMES    allowed URL schemes of webhook targets: 'https' (default) or 'https,http'; https is always included, http
//                               only where the owner allows it (the worker logs notifier.webhook_plain_http at start)
//   NOTIFIER_WEBHOOK_PORTS      'any' (default, as the cloud checks) or a list of ports and ranges: '443,8443,9000-9100'
//   NOTIFIER_WEBHOOK_DENY_CIDRS networks never reached, comma separated, added to the deny list of the cloud checks (CLOUD_POLICY)
//                               and CLOUD_PROBE_DENY_CIDRS; target names are resolved through CLOUD_PROBE_RESOLVERS;
//                               the addresses are public ones only in any case (the SSRF policy of the checks)
//   WORKER_SCHEDULED_SENDS      'on' or 'off' (default off, logged as notifier.scheduled_sends_off at every start of a notifier): this
//                               process runs the jobs of the scheduled sends (T-328, wired by T-340: the daily digest, the shift reminders
//                               and the SLO burn alerts, notifier/digest/README.md). They run where the relay runs, so 'on' needs
//                               WORKER_NOTIFIER=on; one instance is enough, several are safe (each send is written once). Needs the
//                               migration of scheduled_sends (0003-93) applied.
//   WORKER_SHIFT_REMINDERS      optional 'on' or 'off', inherits WORKER_SCHEDULED_SENDS if unset or empty
//   WORKER_SLO_BURN_ALERTS      optional 'on' or 'off', inherits WORKER_SCHEDULED_SENDS if unset or empty
//
// Status page mail (T-271, notifier/status). With NOTIFIER_EMAIL=on, never required: on when both are set, off when neither is, one
// without the other is a start error. Off: the mails to subscribers wait for an instance that has them (they expire after 60 min).
// The values are the API's. Never in an error or a log. Since T-270 the API checks an unsubscribe link by the hash the worker stores
// before the mail (unsubscribe_links, migration 0004-12 applied first), not by a key: changing the first key keeps old links.
//   STATUS_LINK_KEYS     PROVISIONAL Q-24  comma separated base64 keys of at least 32 bytes (at most 4), the first one makes the links
//   STATUS_PUBLIC_URL    PROVISIONAL Q-24  origin of the public status pages (apps/status): https, http only on loopback
//
// Invite mail (T-251, notifier/invite). With NOTIFIER_EMAIL=on this instance sends the letters of invites (outbox kind invite_email); it
// needs ENCRYPTION_KEY (the same keyring as the API: the token of an invite travels encrypted in its outbox row). Off: the letters wait
// for an instance that sends them (they expire after 60 min).
//   PUBLIC_URL           PROVISIONAL Q-24  origin of the web app, the same name, value and rules as the API's (auth/settings.ts): an origin
//                        only, https, http only on a loopback host. Optional, checked whenever it is set: without it the letter carries
//                        the invite code instead of the link, as the API did before T-251
//
// Push (T-304, wired from T-054; read by pushConfigFromEnv, notifier/push/config.ts). With WORKER_NOTIFIER=on, never required: a provider
// is on when all of its variables are set, off when none is, anything in between is a start error. No provider at all: push deliveries
// are cancelled at once (push_off, worker.ts). All instances of one deployment share these (INTERIM). Never in an error or a log.
//   APNS_KEY_ID, APNS_TEAM_ID, APNS_BUNDLE_ID, APNS_PRIVATE_KEY   PROVISIONAL Q-17/Q-24  the APNs provider (.p8 key) for iOS
//   APNS_ENVIRONMENT                                              PROVISIONAL Q-17       production (default) or sandbox
//   FCM_SERVICE_ACCOUNT                                           PROVISIONAL Q-17/Q-24  the JSON key of a Google service account (Android)
//
// Telegram (T-300, wired from T-053; read by telegramSettingsFromEnv, notifier/telegram/settings.ts). Never in an error or a log.
//   NOTIFIER_TELEGRAM        'on' or 'off', required with WORKER_NOTIFIER=on: this instance sends telegram deliveries (then
//                            ENCRYPTION_KEY is required: the token of a company bot is an encrypted secret, and the «Беру» buttons are
//                            signed under the keyring, label dozor/v1/mac/telegram-callback, T-301). TELEGRAM_CALLBACK_KEYS (T-053) is
//                            no longer read here; only the API keeps it for a while, verify only (API telegram README)
//   TELEGRAM_BOT_TOKEN       PROVISIONAL Q-24, INTERIM Q-11  optional, the shared Dozor bot (`<id>:<secret>`), checked when set. Writes to
//                            chats confirmed with a code of their channel and to linked personal contacts (Q-114 answered, T-372,
//                            notifier/core/audience.ts SHARED_BOT_INTERIM_Q114); unset, the worker logs notifier.telegram_shared_bot_missing
//                            at every start and those deliveries fail (telegram.no_shared_bot)
//   PUBLIC_URL               (above) an https origin gives the messages the «Открыть» button; http or unset: no button
//
// The AI summary of open incidents (T-082, ai/README.md; read by aiSettingsFromEnv of @dozor/contracts/incidents/ai, the same names and
// rules as the API's ai module). Runs with the scheduler (WORKER_SCHEDULER=on). Never required: a region without its keys has no provider
// (its AI is off); no provider at all: the sweep does not start. A variable set wrong is ignored and named once (ai.settings_ignored),
// never its value; it is not a start error (AI is optional). Never in an error or a log.
//   ANTHROPIC_API_KEY        Claude (region eu)
//   ANTHROPIC_MODEL          optional, default claude-opus-5-5
//   ANTHROPIC_BASE_URL       optional, https only, default https://api.anthropic.com
//   YANDEX_GPT_API_KEY       YandexGPT (region ru), with YANDEX_GPT_FOLDER_ID
//   YANDEX_GPT_FOLDER_ID     the Yandex Cloud folder (lower-case letters and digits)
//   YANDEX_GPT_MODEL         optional, default yandexgpt/latest
//   YANDEX_GPT_BASE_URL      optional, https only, default https://llm.api.cloud.yandex.net
//   AI_FAKE_PROVIDER         'on': the fake provider for both regions (development and tests); ignored when NODE_ENV=production
import { type AiSettings, aiSettingsFromEnv } from '@dozor/contracts/incidents/ai';
import { CLOUD_REGIONS } from '@dozor/contracts/common';
import {
  type CloudProbeSettings,
  CloudProbeSettingsError,
  cloudProbeSettings,
  createNetworkPolicy,
  type NetworkPolicySpec,
  parseCidr,
  type PortRule,
  withCloudDenyList,
} from '@dozor/checkers/cloud';
import { type Keyring, KeyringError, parseKeyring } from '@dozor/crypto/keyring';
import { Secret } from '@dozor/crypto/redact';
import { type DatabaseOptions, DatabaseConfigError, parseDatabaseUrl } from '@dozor/database/client';
import { type MailerConfig, MailerError, secret, type TlsMode, validateConfig } from '@dozor/mailer/mailer';
import { CLOUD_POLICY } from './checks/rules.ts';
import { INTERIM_REVERIFY_PARAMS, validParams } from './domains/params.ts';
import { type PushConfig, PushConfigError, pushConfigFromEnv } from './notifier/push/index.ts';
import { type TelegramSettings, TelegramSettingsError, telegramSettingsFromEnv } from './notifier/telegram/index.ts';
import { EMAIL_BODY_LIMIT, MAIL_TOTAL_TIMEOUT_MS } from './notifier/core/params.ts';
import { LinkKeyError, publicOrigin, readLinkKeys, type StatusLinks } from './notifier/status/links.ts';
import { type CloudLocation, isCloudLocation } from './schedule/slots.ts';

export class ConfigError extends Error {
  override readonly name = 'ConfigError';
}

export interface WorkerConfig {
  readonly appDatabase: DatabaseOptions;
  readonly systemDatabase: DatabaseOptions;
  readonly amqpUrl: string;
  readonly redisUrl: string;
  readonly locations: readonly CloudLocation[];
  /**
   * CLOUD_LOCATIONS (T-546): the cloud locations of the installation that have a probe. The incident engine never waits for another one
   * and the scheduler publishes no run for it. loadConfig always sets it; absent is every known region (configurations built before
   * T-546, what the engine did then).
   */
  readonly cloudLocations?: readonly CloudLocation[];
  /**
   * Where cloudLocations comes from: 'set' (CLOUD_LOCATIONS), 'worker_locations' (unset: WORKER_LOCATIONS of this process) or
   * 'all_regions' (unset and this process runs none). A derived list is said once at the start of a worker with the scheduler
   * (worker.cloud_locations_derived). loadConfig always sets it; absent is 'set' (nothing to say).
   */
  readonly cloudLocationsFrom?: CloudLocationsFrom;
  readonly scheduler: boolean;
  readonly prefetch: number;
  /** null: WORKER_NOTIFIER=off, this process runs no relay and no delivery consumer. */
  readonly notifier: NotifierConfig | null;
  /**
   * The janitor of this process (T-260). null: it runs none (WORKER_SCHEDULER=off). loadConfig always sets it; absent is null
   * (configurations built before T-260).
   */
  readonly janitor?: JanitorConfig | null;
  /**
   * The re-verification of confirmed domains of this process (T-277). null: it runs none (WORKER_SCHEDULER=off). loadConfig always
   * sets it; absent is null (configurations built before T-277).
   */
  readonly domainReverify?: DomainReverifyConfig | null;
  /**
   * Daily digest and fallback for reminders and SLO alerts (only with the notifier). loadConfig always
   * sets it; absent is false (configurations built before T-340).
   */
  readonly scheduledSends?: boolean;
  readonly shiftReminders?: boolean;
  readonly sloBurnAlerts?: boolean;
  /**
   * CLOUD_PROBE_RESOLVERS and CLOUD_PROBE_DENY_CIDRS (T-355). loadConfig always sets it; absent is the settings of an empty
   * environment (configurations built before T-355): the default public resolvers, no deny list of Dozor's own addresses.
   */
  readonly cloudProbe?: CloudProbeSettings;
  /**
   * The AI providers (T-082, ANTHROPIC_* and YANDEX_GPT_*). loadConfig always sets it; absent is AI off (configurations built before
   * T-082). Holds the keys: never logged.
   */
  readonly ai?: AiSettings;
}

/** A day in milliseconds (the janitor's windows are whole days). */
const DAY_MS = 86_400_000;

/** INTERIM Q-120 (open): heartbeat_runs are kept 30 days, the window of the raw check results (Q-62), until the owner gives one. */
export const HEARTBEAT_RUNS_DAYS_INTERIM_Q120 = 30;
/** The janitor's own default (jobs/janitor janitor.ts): companies per tick. */
export const JANITOR_COMPANIES_PER_TICK = 100;

export interface JanitorConfig {
  /** JANITOR_HEARTBEAT_RUNS_DAYS in milliseconds (JanitorParams.heartbeatRunsRetentionMs). */
  readonly heartbeatRunsRetentionMs: number;
  readonly companiesPerTick: number;
}

const HOUR_MS = 3_600_000;

/** The INTERIM defaults of domains/params.ts in whole hours (6 and 72). */
export const DOMAIN_REVERIFY_INTERVAL_HOURS = INTERIM_REVERIFY_PARAMS.intervalMs / HOUR_MS;
export const DOMAIN_REVERIFY_GRACE_HOURS = INTERIM_REVERIFY_PARAMS.graceMs / HOUR_MS;

export interface DomainReverifyConfig {
  /** ReverifyParams of domains/params.ts. */
  readonly intervalMs: number;
  readonly graceMs: number;
  /** CLOUD_POLICY.denyCidrs, CLOUD_PROBE_DENY_CIDRS and DOMAIN_REVERIFY_DENY_CIDRS: never connected to by the file look-up. */
  readonly denyCidrs: readonly string[];
}

export interface EmailConfig {
  /** Validated by the mailer (validateConfig): host, port, TLS, auth (password as a mailer Secret), sender, timeouts, limits. */
  readonly mailer: MailerConfig;
  readonly messageIdDomain: string;
  /**
   * T-485: PUBLIC_URL (webPublicUrl: an origin, https, http only on a loopback host), the origin of the brand images of the HTML part
   * of every mail of this instance (@dozor/mailer/layout). null: no PUBLIC_URL, the mails go without the layout (plain text, or the bare
   * tenant template). loadConfig always sets it; absent is null (configurations built before T-485).
   */
  readonly brandOrigin?: string | null;
}

export interface WebhookConfig {
  readonly schemes: readonly ('https:' | 'http:')[];
  /** The SSRF policy of the cloud checks (CLOUD_POLICY) with the ports and the extra deny list of this deployment. */
  readonly policy: NetworkPolicySpec;
  /** Decrypts the HMAC secrets of webhook channels (secret-value). Its JSON and inspect forms show ids only, never key material. */
  readonly keyring: Keyring;
}

export interface NotifierConfig {
  /** null: NOTIFIER_EMAIL=off, email deliveries wait for an instance that has the sender. */
  readonly email: EmailConfig | null;
  /** null: NOTIFIER_WEBHOOK=off, webhook deliveries wait for an instance that has the sender. */
  readonly webhook: WebhookConfig | null;
  /** Both providers null: this deployment has no push (worker.ts cancels push deliveries at once). PROVISIONAL Q-17/Q-24. */
  readonly push: PushConfig;
  /**
   * The links of the status page mails (STATUS_LINK_KEYS, STATUS_PUBLIC_URL; PROVISIONAL Q-24). null: this instance sends no status
   * page mail (also whenever NOTIFIER_EMAIL=off); those rows wait for an instance that does. loadConfig always sets it; absent is
   * null (configurations built before T-271).
   */
  readonly statusLinks?: StatusLinks | null;
  /**
   * The letters of invites (T-251): the keyring that opens the token of a row, the origin of the web app. null: this instance sends no
   * invite letter (NOTIFIER_EMAIL=off); those rows wait for an instance that does. loadConfig always sets it; absent is null
   * (configurations built before T-251).
   */
  readonly invites?: InviteMailConfig | null;
  /**
   * The Telegram sender (T-300). null: NOTIFIER_TELEGRAM=off, telegram deliveries wait for an instance that has the sender (they expire
   * after 60 min). loadConfig always sets it; absent is null (configurations built before T-300).
   */
  readonly telegram?: TelegramConfig | null;
}

export interface TelegramConfig {
  /**
   * TELEGRAM_BOT_TOKEN (shared bot: confirmed chats and linked persons, T-372) and PUBLIC_URL. A Secret: the token never
   * reach a log, an error or the JSON of the configuration; worker.ts exposes it once, for the sender.
   */
  readonly settings: Secret<TelegramSettings>;
  /** Decrypts the token of a company bot (secret-value) and signs the «Беру» buttons (T-301). Its JSON and inspect forms show ids only, never key material. */
  readonly keyring: Keyring;
}

export interface InviteMailConfig {
  /** Opens the token of an invite_email row (invite-token). Its JSON and inspect forms show ids only, never key material. */
  readonly keyring: Keyring;
  /** PUBLIC_URL: the origin of the web app; null: the letter carries the invite code. */
  readonly publicUrl: string | null;
}

/**
 * Bounds of one mail. The total is the ceiling of the notifier (MAIL_TOTAL_TIMEOUT_MS, well inside the take of a row); the phases are
 * shares of it. Concurrent sends: twice the prefetch of the delivery consumer (8), so `busy` means a bug, not load.
 */
export const MAIL_TIMEOUTS = {
  totalTimeoutMs: MAIL_TOTAL_TIMEOUT_MS,
  connectTimeoutMs: 10_000,
  greetingTimeoutMs: 15_000,
  idleTimeoutMs: 30_000,
  closeTimeoutMs: 5_000,
} as const;
export const MAIL_LIMITS = { maxConcurrentSends: 16, maxServerResponseBytes: 16_384, maxBodyBytes: EMAIL_BODY_LIMIT } as const;

const MAX_LIST_LENGTH = 4_096;
const MAX_LIST_ITEMS = 256;

/** Hosts of this machine: the only ones reached without TLS. */
const LOCAL_HOSTS: ReadonlySet<string> = new Set(['127.0.0.1', 'localhost', '::1']);

const DATABASE_DEFAULTS = { poolMax: 10, acquireTimeoutMs: 5_000, connectTimeoutMs: 5_000, scopeTimeoutMs: 30_000 } as const;

function database(name: string, value: string | undefined, applicationName: string): DatabaseOptions {
  if (value === undefined || value === '') throw new ConfigError(`${name}: not set`);
  try {
    const params = parseDatabaseUrl(value);
    return { ...params, ...DATABASE_DEFAULTS, applicationName, tls: LOCAL_HOSTS.has(params.host) ? false : {} };
  } catch (error) {
    if (error instanceof DatabaseConfigError) throw new ConfigError(`${name}: ${error.code}`);
    throw new ConfigError(`${name}: invalid`);
  }
}

function brokerUrl(name: string, value: string | undefined, protocols: readonly string[]): string {
  if (value === undefined || value === '') throw new ConfigError(`${name}: not set`);
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    throw new ConfigError(`${name}: not a URL`);
  }
  if (!protocols.includes(url.protocol)) throw new ConfigError(`${name}: protocol must be one of ${protocols.join(', ')}`);
  // A remote broker without TLS would send the password in clear.
  const host = url.hostname.replace(/^\[|\]$/g, '');
  if (!LOCAL_HOSTS.has(host) && !protocols.slice(1).includes(url.protocol))
    throw new ConfigError(`${name}: a remote host needs TLS`);
  return value;
}

function locations(value: string | undefined, name = 'WORKER_LOCATIONS'): CloudLocation[] {
  if (value === undefined || value.trim() === '') return [];
  const list = value.split(',').map((item) => item.trim());
  const unknown = list.filter((item) => !isCloudLocation(item));
  if (unknown.length > 0) throw new ConfigError(`${name}: unknown location (allowed: ${CLOUD_REGIONS.join(', ')})`);
  return [...new Set(list)].filter(isCloudLocation);
}

/**
 * CLOUD_LOCATIONS (T-546, DZ-30): the cloud locations of the installation that have a probe. Unset or empty: the locations of this
 * worker (WORKER_LOCATIONS), or every known region when it runs none (what the engine did before the setting). `none`: no cloud location
 * works (an installation with agents only). A location this worker runs must be in the list.
 */
export type CloudLocationsFrom = 'set' | 'worker_locations' | 'all_regions';

function cloudLocationsFrom(value: string | undefined, runs: readonly CloudLocation[]): CloudLocationsFrom {
  if (value !== undefined && value.trim() !== '') return 'set';
  return runs.length > 0 ? 'worker_locations' : 'all_regions';
}

function cloudLocations(value: string | undefined, runs: readonly CloudLocation[]): CloudLocation[] {
  const unset = value === undefined || value.trim() === '';
  const working: readonly CloudLocation[] = unset ? (runs.length > 0 ? runs : CLOUD_REGIONS) : value.trim() === 'none' ? [] : locations(value, 'CLOUD_LOCATIONS');
  if (runs.some((location) => !working.includes(location))) {
    throw new ConfigError('WORKER_LOCATIONS: a location this worker runs is not in CLOUD_LOCATIONS');
  }
  // The order of the regions, whatever the order of the value.
  return CLOUD_REGIONS.filter((region) => working.includes(region));
}

function flag(name: string, value: string | undefined, fallback: boolean): boolean {
  if (value === undefined || value === '') return fallback;
  if (value === 'on') return true;
  if (value === 'off') return false;
  throw new ConfigError(`${name}: must be on or off`);
}

function integer(name: string, value: string | undefined, fallback: number, min: number, max: number): number {
  if (value === undefined || value === '') return fallback;
  if (!/^\d{1,6}$/.test(value) || Number(value) < min || Number(value) > max)
    throw new ConfigError(`${name}: must be ${min}..${max}`);
  return Number(value);
}

/**
 * Parses ENCRYPTION_KEY whenever it is set, so a malformed key gives the typed ConfigError before anything connects. The check runner
 * parses it again itself (runner/index.ts checkRunner, outside src/config.ts); the configuration keeps the keyring only for the webhook
 * sender. `requiredBy` names what needs it, null: nothing does.
 */
function readKeyring(value: string | undefined, requiredBy: string | null): Keyring | null {
  if (value === undefined || value.trim() === '') {
    if (requiredBy !== null) throw new ConfigError(`ENCRYPTION_KEY: missing (required with ${requiredBy})`);
    return null;
  }
  try {
    return parseKeyring(value);
  } catch (error) {
    // KeyringError carries a code and the position of the entry, never a part of the key.
    if (error instanceof KeyringError) throw new ConfigError(`ENCRYPTION_KEY: ${error.code}${error.entry === null ? '' : ` in entry ${error.entry}`}`);
    throw new ConfigError('ENCRYPTION_KEY: invalid');
  }
}

/** An on/off switch without a default: the deployment states it. */
function requiredFlag(name: string, value: string | undefined, because: string | null): boolean {
  if (value === undefined || value === '') {
    throw new ConfigError(`${name}: not set (${because === null ? 'on or off, there is no default' : `required with ${because}`})`);
  }
  return flag(name, value, false);
}

function required(name: string, value: string | undefined, because: string): string {
  if (value === undefined || value.trim() === '') throw new ConfigError(`${name}: not set (required with ${because})`);
  return value.trim();
}

/** A comma separated list: trimmed, bounded in length and items, no empty item. */
function list(name: string, value: string): string[] {
  if (value.length > MAX_LIST_LENGTH) throw new ConfigError(`${name}: longer than ${MAX_LIST_LENGTH} characters`);
  const items = value.split(',').map((item) => item.trim());
  if (items.length > MAX_LIST_ITEMS) throw new ConfigError(`${name}: more than ${MAX_LIST_ITEMS} items`);
  if (items.some((item) => item === '')) throw new ConfigError(`${name}: empty item`);
  return items;
}

const LABEL = /^[A-Za-z0-9](?:[A-Za-z0-9-]{0,61}[A-Za-z0-9])?$/;

/** A host name of at least two labels, at most 120 characters (the EmailSender bound of a Message-ID domain). */
function domainName(name: string, value: string): string {
  const labels = value.split('.');
  if (value.length > 120 || labels.length < 2 || !labels.every((label) => LABEL.test(label)) || /^\d+$/.test(labels.at(-1) ?? '')) {
    throw new ConfigError(`${name}: must be a host name such as notify.example.com`);
  }
  return value.toLowerCase();
}

const TLS_MODES: readonly TlsMode[] = ['tls', 'starttls', 'plain-loopback'];
const isTlsMode = (value: string): value is TlsMode => TLS_MODES.some((mode) => mode === value);

/** The variable a field of the mailer's validateConfig comes from; the mailer names fields, never values. */
const SMTP_FIELDS: Readonly<Record<string, string>> = {
  host: 'SMTP_HOST',
  port: 'SMTP_PORT',
  tlsMode: 'SMTP_TLS',
  'auth.user': 'SMTP_USER',
  'auth.password': 'SMTP_PASSWORD',
  from: 'SMTP_FROM',
  clientName: 'SMTP_CLIENT_NAME',
};

function email(env: Readonly<Record<string, string | undefined>>): EmailConfig {
  const because = 'NOTIFIER_EMAIL=on';
  const messageIdDomain = domainName('NOTIFIER_MESSAGE_ID_DOMAIN', required('NOTIFIER_MESSAGE_ID_DOMAIN', env['NOTIFIER_MESSAGE_ID_DOMAIN'], because));
  const host = required('SMTP_HOST', env['SMTP_HOST'], because);
  const portText = required('SMTP_PORT', env['SMTP_PORT'], because);
  const port = integer('SMTP_PORT', portText, 0, 1, 65_535);
  const mode = required('SMTP_TLS', env['SMTP_TLS'], because);
  if (!isTlsMode(mode)) throw new ConfigError(`SMTP_TLS: must be one of ${TLS_MODES.join(', ')}`);
  const user = env['SMTP_USER'] ?? '';
  const password = env['SMTP_PASSWORD'] ?? '';
  if ((user === '') !== (password === '')) throw new ConfigError('SMTP_USER: SMTP_USER and SMTP_PASSWORD are set together or not at all');
  const clientName = env['SMTP_CLIENT_NAME'] === undefined || env['SMTP_CLIENT_NAME'] === '' ? messageIdDomain : env['SMTP_CLIENT_NAME'];
  const input = {
    host,
    port,
    tlsMode: mode,
    ...(user === '' ? {} : { auth: { user, password: secret(password) } }),
    from: required('SMTP_FROM', env['SMTP_FROM'], because),
    clientName,
    timeouts: MAIL_TIMEOUTS,
    limits: MAIL_LIMITS,
  };
  let mailer: MailerConfig;
  try {
    mailer = validateConfig(input);
  } catch (error) {
    // MailerError names the field only (never its value): the password is never part of the message.
    const field = error instanceof MailerError ? error.field : undefined;
    throw new ConfigError(`${(field === undefined ? undefined : SMTP_FIELDS[field]) ?? 'SMTP'}: invalid`);
  }
  return { mailer, messageIdDomain };
}

function schemes(value: string | undefined): readonly ('https:' | 'http:')[] {
  if (value === undefined || value.trim() === '') return ['https:'];
  const result: ('https:' | 'http:')[] = [];
  for (const item of list('NOTIFIER_WEBHOOK_SCHEMES', value)) {
    if (item !== 'https' && item !== 'http') throw new ConfigError('NOTIFIER_WEBHOOK_SCHEMES: allowed are https and http');
    if (!result.includes(`${item}:`)) result.push(`${item}:`);
  }
  // http may be added where the owner allows it (the worker warns at every start), never instead of https
  if (!result.includes('https:')) throw new ConfigError('NOTIFIER_WEBHOOK_SCHEMES: must include https');
  return result;
}

function port(text: string): number {
  const value = /^\d{1,5}$/.test(text) ? Number(text) : Number.NaN;
  if (!Number.isInteger(value) || value < 1 || value > 65_535) throw new ConfigError('NOTIFIER_WEBHOOK_PORTS: ports are 1..65535');
  return value;
}

function ports(value: string | undefined): NetworkPolicySpec['ports'] {
  if (value === undefined || value.trim() === '') return CLOUD_POLICY.ports;
  if (value.trim() === 'any') return 'any';
  return list('NOTIFIER_WEBHOOK_PORTS', value).map((item): PortRule => {
    const range = /^(\d+)-(\d+)$/.exec(item);
    if (range === null) return port(item);
    const from = port(range[1] ?? '');
    const to = port(range[2] ?? '');
    if (from > to) throw new ConfigError('NOTIFIER_WEBHOOK_PORTS: a range goes from the lower port to the higher one');
    return [from, to];
  });
}

/** The list of `name` with CLOUD_POLICY.denyCidrs and CLOUD_PROBE_DENY_CIDRS (`cloud`), without repeats. */
function denyCidrs(value: string | undefined, cloud: CloudProbeSettings, name = 'NOTIFIER_WEBHOOK_DENY_CIDRS'): string[] {
  const extra = value === undefined || value.trim() === '' ? [] : list(name, value);
  if (extra.some((cidr) => parseCidr(cidr) === null)) throw new ConfigError(`${name}: not a CIDR (address/prefix)`);
  return [...withCloudDenyList([...CLOUD_POLICY.denyCidrs, ...extra], cloud)];
}

/** CLOUD_PROBE_*: the errors of the checkers name the variable and the rule, never the value. */
function cloudProbe(env: Readonly<Record<string, string | undefined>>): CloudProbeSettings {
  try {
    return cloudProbeSettings(env);
  } catch (error) {
    if (error instanceof CloudProbeSettingsError) throw new ConfigError(error.message);
    throw new ConfigError('CLOUD_PROBE_*: invalid');
  }
}

function domainReverify(env: Readonly<Record<string, string | undefined>>, cloud: CloudProbeSettings): DomainReverifyConfig {
  const intervalHours = integer('DOMAIN_REVERIFY_INTERVAL_HOURS', env['DOMAIN_REVERIFY_INTERVAL_HOURS'], DOMAIN_REVERIFY_INTERVAL_HOURS, 1, 720);
  const graceHours = integer('DOMAIN_REVERIFY_GRACE_HOURS', env['DOMAIN_REVERIFY_GRACE_HOURS'], DOMAIN_REVERIFY_GRACE_HOURS, 0, 2160);
  const cidrs = denyCidrs(env['DOMAIN_REVERIFY_DENY_CIDRS'], cloud, 'DOMAIN_REVERIFY_DENY_CIDRS');
  // A second line, as for the webhooks: the policy of the checkers parses the list again (the look-up builds the same policy).
  try {
    createNetworkPolicy({ addresses: { kind: 'public_only' }, denyCidrs: cidrs, ports: [443] });
  } catch {
    throw new ConfigError('DOMAIN_REVERIFY_DENY_CIDRS: the network policy refuses this value');
  }
  // validParams checks the bounds of the sweep itself (the hours above are inside them).
  const params = validParams({ intervalMs: intervalHours * HOUR_MS, graceMs: graceHours * HOUR_MS });
  return { ...params, denyCidrs: cidrs };
}

function webhook(env: Readonly<Record<string, string | undefined>>, keyring: Keyring, cloud: CloudProbeSettings): WebhookConfig {
  const policy: NetworkPolicySpec = {
    addresses: CLOUD_POLICY.addresses,
    denyCidrs: denyCidrs(env['NOTIFIER_WEBHOOK_DENY_CIDRS'], cloud),
    ports: ports(env['NOTIFIER_WEBHOOK_PORTS']),
  };
  // A second line behind the checks above: the policy of the checkers parses each part again. Each part on its own, so the error
  // names the variable it comes from.
  for (const [name, spec] of [
    ['NOTIFIER_WEBHOOK_DENY_CIDRS', { ...policy, ports: 'any' }],
    ['NOTIFIER_WEBHOOK_PORTS', { ...policy, denyCidrs: [] }],
  ] as const) {
    try {
      createNetworkPolicy(spec);
    } catch {
      throw new ConfigError(`${name}: the network policy refuses this value`);
    }
  }
  return { schemes: schemes(env['NOTIFIER_WEBHOOK_SCHEMES']), policy, keyring };
}

/** Both or neither (see the header). Read only with NOTIFIER_EMAIL=on: the status page mail is a mail. */
function statusLinks(env: Readonly<Record<string, string | undefined>>): StatusLinks | null {
  const rawKeys = env['STATUS_LINK_KEYS'] ?? '';
  const rawUrl = env['STATUS_PUBLIC_URL'] ?? '';
  if (rawKeys.trim() === '' && rawUrl.trim() === '') return null;
  if (rawKeys.trim() === '') throw new ConfigError('STATUS_LINK_KEYS: not set (set together with STATUS_PUBLIC_URL, or neither)');
  if (rawUrl.trim() === '') throw new ConfigError('STATUS_PUBLIC_URL: not set (set together with STATUS_LINK_KEYS, or neither)');
  let keys: Buffer[] | null;
  try {
    keys = readLinkKeys(rawKeys);
  } catch (error) {
    // LinkKeyError names the variable and the rule, never a value.
    if (error instanceof LinkKeyError) throw new ConfigError(error.message);
    throw new ConfigError('STATUS_LINK_KEYS: invalid');
  }
  if (keys === null) throw new ConfigError('STATUS_LINK_KEYS: invalid');
  const publicUrl = publicOrigin(rawUrl);
  if (publicUrl === null) throw new ConfigError('STATUS_PUBLIC_URL: must be an https URL (http only on a loopback host)');
  return { keys, publicUrl };
}

const LOOPBACK_HOSTS: ReadonlySet<string> = new Set(['127.0.0.1', 'localhost', '[::1]']);

/** PUBLIC_URL with the rules of the API (auth/settings.ts publicUrlOf): an origin only; https, http only on a loopback host. */
export function webPublicUrl(value: string | undefined): string | null {
  if (value === undefined || value.trim() === '') return null;
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    throw new ConfigError('PUBLIC_URL: not a URL');
  }
  if (url.pathname !== '/' || url.search !== '' || url.hash !== '' || url.username !== '' || url.password !== '') {
    throw new ConfigError('PUBLIC_URL: an origin only (scheme, host, port)');
  }
  if (url.protocol !== 'https:' && !(url.protocol === 'http:' && LOOPBACK_HOSTS.has(url.hostname))) {
    throw new ConfigError('PUBLIC_URL: https, or http on a loopback host');
  }
  return url.origin;
}

/** PushConfigError names the variable and never the value: its message is kept as it is. */
function push(env: Readonly<Record<string, string | undefined>>): PushConfig {
  try {
    return pushConfigFromEnv(env);
  } catch (error) {
    if (error instanceof PushConfigError) throw new ConfigError(error.message);
    throw new ConfigError('APNS_*/FCM_SERVICE_ACCOUNT: invalid');
  }
}

/** TelegramSettingsError names the variable and the rule, never the value: its message is kept as it is. */
function telegram(env: Readonly<Record<string, string | undefined>>, keyring: Keyring): TelegramConfig {
  try {
    return { settings: new Secret(telegramSettingsFromEnv(env)), keyring };
  } catch (error) {
    if (error instanceof TelegramSettingsError) throw new ConfigError(error.message);
    throw new ConfigError('TELEGRAM_*: invalid');
  }
}

function janitor(env: Readonly<Record<string, string | undefined>>): JanitorConfig {
  const days = integer('JANITOR_HEARTBEAT_RUNS_DAYS', env['JANITOR_HEARTBEAT_RUNS_DAYS'], HEARTBEAT_RUNS_DAYS_INTERIM_Q120, 1, 3650);
  return {
    heartbeatRunsRetentionMs: days * DAY_MS,
    companiesPerTick: integer('JANITOR_COMPANIES_PER_TICK', env['JANITOR_COMPANIES_PER_TICK'], JANITOR_COMPANIES_PER_TICK, 1, 10_000),
  };
}

export function loadConfig(env: Readonly<Record<string, string | undefined>>): WorkerConfig {
  const runs = locations(env['WORKER_LOCATIONS']);
  // No default: a worker that silently delivers nothing must not be possible (DECISIONS, T-221).
  const notifierOn = requiredFlag('WORKER_NOTIFIER', env['WORKER_NOTIFIER'], null);
  const emailOn = notifierOn && requiredFlag('NOTIFIER_EMAIL', env['NOTIFIER_EMAIL'], 'WORKER_NOTIFIER=on');
  const webhookOn = notifierOn && requiredFlag('NOTIFIER_WEBHOOK', env['NOTIFIER_WEBHOOK'], 'WORKER_NOTIFIER=on');
  const telegramOn = notifierOn && requiredFlag('NOTIFIER_TELEGRAM', env['NOTIFIER_TELEGRAM'], 'WORKER_NOTIFIER=on');
  const needsKey = [
    runs.length > 0 ? 'WORKER_LOCATIONS' : null,
    webhookOn ? 'NOTIFIER_WEBHOOK=on' : null,
    emailOn ? 'NOTIFIER_EMAIL=on' : null,
    telegramOn ? 'NOTIFIER_TELEGRAM=on' : null,
  ].filter((name) => name !== null);
  // checked whenever it is set (a typo never waits for the first invite)
  const publicUrl = webPublicUrl(env['PUBLIC_URL']);
  const scheduler = flag('WORKER_SCHEDULER', env['WORKER_SCHEDULER'], true);
  const cleaning = janitor(env);
  // read first: the deny lists of the domain look-up and the webhooks add Dozor's own addresses
  const cloud = cloudProbe(env);
  const reverify = domainReverify(env, cloud);
  const scheduledSends = flag('WORKER_SCHEDULED_SENDS', env['WORKER_SCHEDULED_SENDS'], false);
  const shiftReminders = flag('WORKER_SHIFT_REMINDERS', env['WORKER_SHIFT_REMINDERS'], scheduledSends);
  const sloBurnAlerts = flag('WORKER_SLO_BURN_ALERTS', env['WORKER_SLO_BURN_ALERTS'], scheduledSends);
  // the jobs run where the relay runs (notifier/digest/README.md): a switch that would write rows nobody here relays is refused
  if (scheduledSends && !notifierOn) throw new ConfigError('WORKER_SCHEDULED_SENDS: on needs WORKER_NOTIFIER=on');
  if (shiftReminders && !notifierOn) throw new ConfigError('WORKER_SHIFT_REMINDERS: on needs WORKER_NOTIFIER=on');
  if (sloBurnAlerts && !notifierOn) throw new ConfigError('WORKER_SLO_BURN_ALERTS: on needs WORKER_NOTIFIER=on');
  const config: WorkerConfig = {
    appDatabase: database('DATABASE_URL', env['DATABASE_URL'], 'dozor-worker'),
    systemDatabase: database('DATABASE_SYSTEM_URL', env['DATABASE_SYSTEM_URL'], 'dozor-scheduler'),
    // The first protocol is the plain one, allowed only for this machine.
    amqpUrl: brokerUrl('AMQP_URL', env['AMQP_URL'], ['amqp:', 'amqps:']),
    redisUrl: brokerUrl('REDIS_URL', env['REDIS_URL'], ['redis:', 'rediss:']),
    locations: runs,
    cloudLocations: cloudLocations(env['CLOUD_LOCATIONS'], runs),
    cloudLocationsFrom: cloudLocationsFrom(env['CLOUD_LOCATIONS'], runs),
    scheduler,
    prefetch: integer('WORKER_PREFETCH', env['WORKER_PREFETCH'], 16, 1, 256),
    notifier: null,
    janitor: scheduler ? cleaning : null,
    domainReverify: scheduler ? reverify : null,
    scheduledSends,
    shiftReminders,
    sloBurnAlerts,
    cloudProbe: cloud,
    ai: aiSettingsFromEnv(env),
  };
  const keyring = readKeyring(env['ENCRYPTION_KEY'], needsKey.length === 0 ? null : needsKey.join(' or '));
  if (!notifierOn) return config;
  return {
    ...config,
    notifier: {
      // T-485: the brand images of every mail come from the web app (PUBLIC_URL), also those of status pages (not STATUS_PUBLIC_URL)
      email: emailOn ? { ...email(env), brandOrigin: publicUrl } : null,
      // readKeyring refused a missing key above when the webhook sender is on
      webhook: webhookOn && keyring !== null ? webhook(env, keyring, cloud) : null,
      push: push(env),
      statusLinks: emailOn ? statusLinks(env) : null,
      // readKeyring refused a missing key above when the email sender is on
      invites: emailOn && keyring !== null ? { keyring, publicUrl } : null,
      // readKeyring refused a missing key above when the Telegram sender is on
      telegram: telegramOn && keyring !== null ? telegram(env, keyring) : null,
    },
  };
}

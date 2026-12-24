import type { useApi } from '../../app/public';
import {
  chatProofCodeIsValid,
  parseChannel,
  parseChatProof,
  parseChatProofList,
  parseDeliveryStats,
  parseDigest,
  parseRoutes,
  parseRules,
  parseSecretRow,
  parseTemplate,
  parseTestAllResult,
  parseTestResult,
  type DigestRecord,
  type RuleSet,
  type RulesRecord,
  type TemplateRecord,
} from './contract';

/**
 * API of G2, G3, G4 and N5 = `packages/contracts/src/{alerting,channels,routes,digest,templates}`; paths are relative to the api base.
 * Served by the API (rules, documents and channels controllers); `wire.test.ts` checks every call against the contract (T-167), except
 * `/integrations`: in the contract, not served yet (Q-122), so G4 shows a quiet note on its 404 instead of an error. ASSUMED, not in the
 * contract, one place to change when the backend decides:
 *
 *   1. `GET /channels` answers an array of Channel (the contract's `list(Channel, 500)`), not an envelope.
 *   2. A webhook URL may carry a token in its path or query: the screen shows only its host. A secret is never shown (SecretRef only).
 *   3. `POST /channels/{id}/test` answers 200 `{ok, error?}`; `ok: false` is a failed delivery, not a failed request. Not idempotent by
 *      design, but the client API wants a key on a POST: a fresh one per click.
 *   4. Integrations (G4; the contract's shape, no server yet, Q-122): `GET|PUT /integrations` with `{items: [{id, enabled}], alert_history_days}`. `id` is one of
 *      prometheus | grafana | opentelemetry | github; an id this client does not know is kept and sent back as it came.
 *   5. Thresholds (Q-25 is open): which check kind carries which metric is `METRICS` of rules.ts. The HTTP check reports latency in
 *      MILLISECONDS, so p95 is shown and saved in ms; it has no share of 5xx, so `errors_5xx` is marked in the screen as a Prometheus
 *      metric pending Q-25 (it is stored under kind `http` meanwhile). Per-environment overrides are not edited here (they are sent back
 *      unchanged); G4 sends the user to features/environments. Check kinds of a NEWER server are not sent back (the strict request would
 *      refuse the whole document); the screen says how many were left out. Event rows this client does not know, and rows of channels it
 *      does not list, ARE sent back as read. A level may be null; a saved `{warning: null, critical: 5}` stays valid until it is edited.
 *   5a. Q-08 (assumption): a missing critical level is allowed for CPU and for a metric that has none saved (`criticalOptional`).
 *   6. "Reliable delivery" has no setting in the contract: its numbers are shown from core (SPEC_OUTBOX_POLICY), read-only.
 *   6a. (T-345, closes the API gaps of T-341) `GET /channels/delivery-stats` serves the counters of the mockup (queued, expired in
 *       the window, errors) per channel and in total; `truncated` means every number is a lower bound. `DELETE /channels/{id}` answers
 *       204; a channel an escalation policy still names is refused with 409 `conflict`, whose message names the policies (shown as
 *       data). `POST /channels/test` tests every ENABLED channel (at most a server cap per call, the rest is `not_tested`) and answers
 *       one result per channel; it shares the rate limit of the single test, so a 429 means another test is running.
 *   6b. A test through the shared Telegram bot (a telegram channel without `bot_token`) is answered `ok: false` and NOTHING is sent
 *       (Q-114); the screen knows such a channel from its config, not from the text of `error`. `error` is the server's sentence and is
 *       shown as data.
 *   6c. (T-433, API T-372, owner answer to Q-114) The shared bot writes only to a chat in which a one-time code of the channel was
 *       posted. `POST /telegram/chat-proofs {channel_id}` issues the code (`url` = t.me `?startgroup=<code>`, `start_command` =
 *       `/start@<bot> <code>`, `expires_at`); a fresh Idempotency-Key per click, the server never replays the answer. The code is a bearer
 *       credential: it lives only in the state of the panel that shows it (chat-proof.ts, ChatProofPanel.tsx), never in the query cache.
 *       `GET /telegram/chat-proofs` lists every telegram channel without a bot of its own: `confirmed`, the title and type of the
 *       confirmed chat, and the expiry of a code that still works. The API does NOT report how many wrong codes are left (Q-114 interim
 *       CHAT_PROOF_MAX_ATTEMPTS = 5): the screen names the limit, not the remainder.
 *   7. A PUT is idempotent (replaces the whole document), so it carries no Idempotency-Key.
 *   8. Roles follow the endpoints: rules - engineer; routes, digest, templates, channels - admin (provisional, Q-54). The server decides again.
 */
export interface ChannelView {
  readonly id: string;
  readonly name: string;
  readonly type: string;
  readonly enabled: boolean;
  /** One short line for the list: chat id, the e-mail addresses, or the host of a webhook. Never a secret, never a full URL. */
  readonly detail: string;
  /** What the edit dialog starts from. A webhook keeps its host only (the URL may carry a token); secrets are names, never values. */
  readonly config: ChannelConfigView;
}

export type ChannelConfigView =
  /** `botToken` null = the shared Dozor bot (Q-11); its test never sends (Q-114). */
  | { readonly type: 'telegram'; readonly chatId: string; readonly topicId: number | null; readonly botToken: string | null }
  | { readonly type: 'email'; readonly addresses: readonly string[] }
  | { readonly type: 'webhook'; readonly host: string; readonly hmacSecret: string | null }
  | { readonly type: 'push' }
  /** A type of a newer server: listed, routed, never edited. */
  | { readonly type: 'unknown' };

/** The config of a channel as the contract sends it (snake_case); secrets are `{secret: name}` references. */
export type ChannelConfigBody =
  | { readonly chat_id: string; readonly topic_id?: number; readonly bot_token?: { readonly secret: string } }
  | { readonly addresses: readonly string[] }
  | { readonly url: string; readonly hmac_secret?: { readonly secret: string } }
  | Readonly<Record<string, never>>;

export interface ChannelCreateBody {
  readonly type: 'telegram' | 'email' | 'webhook' | 'push';
  readonly name: string;
  readonly enabled: boolean;
  readonly config: ChannelConfigBody;
}

/** PATCH: `type` is required and cannot change; `config`, when sent, replaces the whole config. */
export interface ChannelPatchBody {
  readonly type: 'telegram' | 'email' | 'webhook' | 'push';
  readonly name?: string;
  readonly enabled?: boolean;
  readonly config?: ChannelConfigBody;
}

export interface ChannelTestOutcome {
  readonly ok: boolean;
  /** The server's one fixed sentence (English) when `ok` is false; null when it gave none. */
  readonly error: string | null;
}

export interface DeliveryCountsView {
  readonly queued: number;
  readonly expired: number;
  readonly errors: number;
}

/** The delivery counters of G3 (GET /channels/delivery-stats). */
export interface DeliveryStatsView {
  readonly windowHours: number;
  /** The server read a bounded part of the window: every number is a lower bound. */
  readonly truncated: boolean;
  /** Every delivery of the window, personal contacts of members included. */
  readonly totals: DeliveryCountsView;
  /** By channel id in lower case; a channel not here (added after the read) has no counters to show yet. */
  readonly byChannel: ReadonlyMap<string, DeliveryCountsView>;
}

/** The test of every enabled channel (POST /channels/test): one result per tested channel, in the order of the list. */
export interface TestAllOutcome {
  readonly results: readonly { readonly channelId: string; readonly ok: boolean; readonly error: string | null }[];
  /** Enabled channels over the server's cap of one call, not tested. */
  readonly notTested: number;
}

/** A code that confirms the chat of a channel on the shared bot (POST /telegram/chat-proofs). A bearer credential until used. */
export interface ChatProofCode {
  /** `https://t.me/<bot>?startgroup=<code>`: Telegram offers to add the bot to a group and posts the command there. */
  readonly url: string;
  /** `/start@<bot> <code>`, for a chat the bot is already in (a Telegram channel has no startgroup). */
  readonly command: string;
  /** The expiry by the SERVER's clock (ms); null when unreadable. A hint only, see chat-proof.ts proofDeadline. */
  readonly expiresAt: number | null;
}

export type ChatType = 'group' | 'supergroup' | 'channel';

/** Whether the chat of a channel on the shared bot is confirmed (GET /telegram/chat-proofs). */
export interface ChatProofStateView {
  /** Lower case. */
  readonly channelId: string;
  /** The stored chat is the one a code was posted in: the shared bot writes to it. */
  readonly confirmed: boolean;
  /** Server clock, ms; null when not confirmed. */
  readonly confirmedAt: number | null;
  /** Chosen by whoever owns the chat: shown as text only. */
  readonly chatTitle: string | null;
  /** A type of a newer server reads as null. */
  readonly chatType: ChatType | null;
  /** The expiry of a code that can still be used (server clock, ms); null when there is none. */
  readonly codeExpiresAt: number | null;
}

/** A secret a channel may reference (the server takes `password` and `token` secrets only). */
export interface SecretOption {
  readonly name: string;
  readonly type: string;
}

export interface RouteEntry {
  readonly event: string;
  readonly channelId: string;
}

export interface IntegrationItem {
  readonly id: string;
  readonly enabled: boolean;
}
export interface IntegrationsRecord {
  readonly items: readonly IntegrationItem[];
  readonly alertHistoryDays: number;
}

export interface DigestInput {
  readonly enabled: boolean;
  readonly time: string;
  readonly timezone: string;
  readonly sections: readonly string[];
}

export interface AlertingSource {
  getRules(signal: AbortSignal): Promise<RulesRecord>;
  putRules(body: { defaults: RuleSet; overrides: RulesRecord['overrides'] }): Promise<RulesRecord>;
  listChannels(signal: AbortSignal): Promise<readonly ChannelView[]>;
  /** POST /channels with the key of the user's action (kept across retries of an unknown outcome). */
  createChannel(body: ChannelCreateBody, idempotencyKey: string): Promise<ChannelView>;
  updateChannel(id: string, body: ChannelPatchBody): Promise<ChannelView>;
  /**
   * `DELETE /channels/{id}` (T-345). Optional: a source without it (an older server) gets no delete button; the HTTP source has it.
   */
  deleteChannel?: (id: string) => Promise<void>;
  testChannel(id: string, event?: string): Promise<ChannelTestOutcome>;
  /** POST /channels/test: every enabled channel at once (the G3 header button). A fresh key per click, like the single test. */
  testAllChannels(): Promise<TestAllOutcome>;
  getDeliveryStats(signal: AbortSignal): Promise<DeliveryStatsView>;
  /** POST /telegram/chat-proofs: a new code for a telegram channel on the shared bot (any older code of the channel stops working). */
  issueChatProof(channelId: string, signal: AbortSignal): Promise<ChatProofCode>;
  /** GET /telegram/chat-proofs: the telegram channels on the shared bot and whether their chat is confirmed. */
  listChatProofs(signal: AbortSignal): Promise<readonly ChatProofStateView[]>;
  /** Names of the secrets a channel may reference (GET /secrets, admin). Values never travel. */
  listSecretOptions(signal: AbortSignal): Promise<readonly SecretOption[]>;
  getRoutes(signal: AbortSignal): Promise<readonly RouteEntry[]>;
  putRoutes(routes: readonly RouteEntry[]): Promise<readonly RouteEntry[]>;
  getDigest(signal: AbortSignal): Promise<DigestRecord>;
  putDigest(digest: DigestInput): Promise<DigestRecord>;
  getTemplate(event: string, channel: string, signal: AbortSignal): Promise<TemplateRecord>;
  putTemplate(event: string, channel: string, body: string): Promise<TemplateRecord>;
  getIntegrations(signal: AbortSignal): Promise<IntegrationsRecord>;
  putIntegrations(value: IntegrationsRecord): Promise<IntegrationsRecord>;
}

function isRecord(v: unknown): v is Record<string, unknown> {
  return typeof v === 'object' && v !== null && !Array.isArray(v);
}

function need<T>(value: T | null, what: string): T {
  if (value === null) throw new TypeError(`alerting: ${what} does not match the contract`);
  return value;
}

/** Host only: a webhook URL is a secret-bearing string. */
export function hostOf(url: unknown): string {
  if (typeof url !== 'string') return '';
  try {
    return new URL(url).host;
  } catch {
    return '';
  }
}

/** The name of a `{secret: name}` reference; null when there is none or it is not of that form. */
function secretNameOf(ref: unknown): string | null {
  return isRecord(ref) && typeof ref['secret'] === 'string' && ref['secret'] !== '' ? ref['secret'] : null;
}

function configView(type: string, config: Record<string, unknown>): ChannelConfigView {
  if (type === 'telegram') {
    const topic = config['topic_id'];
    return {
      type,
      chatId: typeof config['chat_id'] === 'string' ? config['chat_id'] : '',
      topicId: typeof topic === 'number' && Number.isSafeInteger(topic) && topic >= 1 ? topic : null,
      botToken: secretNameOf(config['bot_token']),
    };
  }
  if (type === 'email') return { type, addresses: Array.isArray(config['addresses']) ? config['addresses'].filter((a): a is string => typeof a === 'string') : [] };
  if (type === 'webhook') return { type, host: hostOf(config['url']), hmacSecret: secretNameOf(config['hmac_secret']) };
  if (type === 'push') return { type };
  return { type: 'unknown' };
}

export function toChannelView(raw: unknown): ChannelView {
  const row = need(parseChannel(raw), 'a channel') as Record<string, unknown>;
  const id = row['id'];
  const name = row['name'];
  if (typeof id !== 'string' || typeof name !== 'string') throw new TypeError('alerting: a channel without id or name');
  const config = isRecord(row['config']) ? row['config'] : {};
  const type = typeof row['type'] === 'string' ? row['type'] : 'unknown';
  const view = configView(type, config);
  let detail = '';
  if (view.type === 'telegram') detail = view.chatId;
  else if (view.type === 'email') detail = view.addresses.join(', ');
  else if (view.type === 'webhook') detail = view.host;
  return { id, name, type, enabled: row['enabled'] === true, detail, config: view };
}

export function parseTestOutcome(raw: unknown): ChannelTestOutcome {
  const parsed = need(parseTestResult(raw), 'the test answer');
  return { ok: parsed.ok, error: typeof parsed.error === 'string' && parsed.error !== '' ? parsed.error : null };
}

/** The client schema keeps no bounds (a newer server), so a count is checked here: a whole number from 0, never NaN or negative. */
function count(n: number, what: string): number {
  if (!Number.isSafeInteger(n) || n < 0) throw new TypeError(`alerting: ${what} is not a count`);
  return n;
}
const countsOf = (c: DeliveryCountsView): DeliveryCountsView => ({ queued: count(c.queued, 'queued'), expired: count(c.expired, 'expired'), errors: count(c.errors, 'errors') });

export function parseDeliveryStatsView(raw: unknown): DeliveryStatsView {
  const parsed = need(parseDeliveryStats(raw), 'the delivery counters');
  if (count(parsed.window_hours, 'the window') < 1) throw new TypeError('alerting: the window of the counters is empty');
  const byChannel = new Map<string, DeliveryCountsView>();
  for (const c of parsed.channels) byChannel.set(c.channel_id.toLowerCase(), countsOf(c));
  return { windowHours: parsed.window_hours, truncated: parsed.truncated, totals: countsOf(parsed.totals), byChannel };
}

export function parseTestAllOutcome(raw: unknown): TestAllOutcome {
  const parsed = need(parseTestAllResult(raw), 'the test of every channel');
  return {
    results: parsed.results.map((r) => ({ channelId: r.channel_id, ok: r.ok, error: typeof r.error === 'string' && r.error !== '' ? r.error : null })),
    notTested: count(parsed.not_tested, 'not_tested'),
  };
}

/**
 * How long the web waits for the test of every channel: the server's own deadline (5 rounds of 10 s, apps/api channels-test-all.ts
 * TEST_ALL) and a margin. ASSUMED here, the contract does not carry it.
 */
export const TEST_ALL_TIMEOUT_MS = 60_000;

/**
 * The only forms of a chat-proof answer the screen shows (6c): the t.me link of a bot username with `startgroup` of the code, and the
 * command of the same bot with the same code. Anything else (another host, a `javascript:` URL, extra parameters, a code that differs
 * between the two) is refused, never rendered as a link.
 */
const PROOF_URL = /^https:\/\/t\.me\/([A-Za-z0-9_]{5,32})\?startgroup=([A-Za-z0-9_-]{60})$/;
const PROOF_COMMAND = /^\/start@([A-Za-z0-9_]{5,32}) ([A-Za-z0-9_-]{60})$/;

const timeOf = (v: string | null | undefined): number | null => {
  if (typeof v !== 'string') return null;
  const n = Date.parse(v);
  return Number.isFinite(n) ? n : null;
};

export function parseChatProofCode(raw: unknown): ChatProofCode {
  const p = need(parseChatProof(raw), 'the chat confirmation code');
  const url = PROOF_URL.exec(p.url);
  const command = PROOF_COMMAND.exec(p.start_command);
  if (!chatProofCodeIsValid(p.code) || url === null || command === null || url[1] !== command[1] || url[2] !== p.code || command[2] !== p.code) {
    throw new TypeError('alerting: the chat confirmation code is not of the expected form');
  }
  return { url: p.url, command: p.start_command, expiresAt: timeOf(p.expires_at) };
}

const CHAT_TYPES: readonly ChatType[] = ['group', 'supergroup', 'channel'];
/** The server cuts a title to 64 code points; a longer one (another origin) is cut here, so a title never stretches the screen. */
const MAX_TITLE = 128;

export function parseChatProofStates(raw: unknown): ChatProofStateView[] {
  const parsed = need(parseChatProofList(raw), 'the chat confirmations');
  return parsed.items.map((i) => {
    const title = typeof i.chat_title === 'string' && i.chat_title !== '' ? Array.from(i.chat_title).slice(0, MAX_TITLE).join('') : null;
    return {
      channelId: i.channel_id.toLowerCase(),
      confirmed: i.confirmed,
      confirmedAt: timeOf(i.confirmed_at),
      chatTitle: title,
      chatType: CHAT_TYPES.find((c) => c === i.chat_type) ?? null,
      codeExpiresAt: timeOf(i.code_expires_at),
    };
  });
}

/** Secrets a channel may reference: `password` and `token` (what the server takes for a bot token or an HMAC key), names sorted. */
export function parseSecretOptions(raw: unknown): SecretOption[] {
  if (!Array.isArray(raw)) throw new TypeError('alerting: the secrets answer is not a list');
  const out: SecretOption[] = [];
  for (const item of raw as unknown[]) {
    const row = parseSecretRow(item);
    // one unreadable row does not hide the others: this list is only a suggestion, the name field takes any valid name
    if (row === null || typeof row.name !== 'string' || (row.type !== 'password' && row.type !== 'token')) continue;
    out.push({ name: row.name, type: row.type });
  }
  return out.sort((a, b) => a.name.localeCompare(b.name));
}

export function parseChannelList(raw: unknown): ChannelView[] {
  if (!Array.isArray(raw)) throw new TypeError('alerting: the channels answer is not a list');
  return (raw as unknown[]).map(toChannelView);
}

export function parseRouteList(raw: unknown): RouteEntry[] {
  const parsed = need(parseRoutes(raw), 'the routes');
  return parsed.routes.map((r) => ({ event: r.event, channelId: r.channel_id }));
}

export function parseIntegrations(raw: unknown): IntegrationsRecord {
  if (!isRecord(raw) || !Array.isArray(raw['items'])) throw new TypeError('alerting: the integrations answer is malformed');
  const days = raw['alert_history_days'];
  if (typeof days !== 'number' || !Number.isInteger(days) || days < 1) throw new TypeError('alerting: alert_history_days is malformed');
  const items = (raw['items'] as unknown[]).map((i): IntegrationItem => {
    if (!isRecord(i) || typeof i['id'] !== 'string' || typeof i['enabled'] !== 'boolean') throw new TypeError('alerting: an integration is malformed');
    return { id: i['id'], enabled: i['enabled'] };
  });
  return { items, alertHistoryDays: days };
}

const enc = encodeURIComponent;

export function createHttpAlertingSource(api: ReturnType<typeof useApi>): AlertingSource {
  const template = (event: string, channel: string): string => `/templates/${enc(event)}/${enc(channel)}`;
  return {
    getRules: (signal) => api.request({ path: '/alert-rules', signal, parse: (r) => need(parseRules(r), 'the alert rules') }),
    putRules: (body) => api.request({ method: 'PUT', path: '/alert-rules', body, parse: (r) => need(parseRules(r), 'the alert rules') }),
    listChannels: (signal) => api.request({ path: '/channels', signal, parse: parseChannelList }),
    createChannel: (body, idempotencyKey) => api.request({ method: 'POST', path: '/channels', body, idempotencyKey, parse: toChannelView }),
    updateChannel: (id, body) => api.request({ method: 'PATCH', path: `/channels/${enc(id)}`, body, parse: toChannelView }),
    deleteChannel: (id) => api.request({ method: 'DELETE', path: `/channels/${enc(id)}`, parse: () => undefined }),
    testChannel: (id, event) => api.request({
      method: 'POST', path: `/channels/${enc(id)}/test`, ...(event === undefined ? {} : { query: { event } }),
      idempotencyKey: api.newIdempotencyKey(), parse: parseTestOutcome,
    }),
    testAllChannels: () => api.request({ method: 'POST', path: '/channels/test', idempotencyKey: api.newIdempotencyKey(), timeoutMs: TEST_ALL_TIMEOUT_MS, parse: parseTestAllOutcome }),
    getDeliveryStats: (signal) => api.request({ path: '/channels/delivery-stats', signal, parse: parseDeliveryStatsView }),
    issueChatProof: (channelId, signal) =>
      api.request({ method: 'POST', path: '/telegram/chat-proofs', body: { channel_id: channelId }, idempotencyKey: api.newIdempotencyKey(), signal, parse: parseChatProofCode }),
    listChatProofs: (signal) => api.request({ path: '/telegram/chat-proofs', signal, parse: parseChatProofStates }),
    listSecretOptions: (signal) => api.request({ path: '/secrets', signal, parse: parseSecretOptions }),
    getRoutes: (signal) => api.request({ path: '/routes', signal, parse: parseRouteList }),
    putRoutes: (routes) => api.request({ method: 'PUT', path: '/routes', body: { routes: routes.map((r) => ({ event: r.event, channel_id: r.channelId })) }, parse: parseRouteList }),
    getDigest: (signal) => api.request({ path: '/digest', signal, parse: (r) => need(parseDigest(r), 'the digest') }),
    putDigest: (digest) => api.request({ method: 'PUT', path: '/digest', body: digest, parse: (r) => need(parseDigest(r), 'the digest') }),
    getTemplate: (event, channel, signal) => api.request({ path: template(event, channel), signal, parse: (r) => need(parseTemplate(r), 'the template') }),
    putTemplate: (event, channel, body) => api.request({ method: 'PUT', path: template(event, channel), body: { body }, parse: (r) => need(parseTemplate(r), 'the template') }),
    getIntegrations: (signal) => api.request({ path: '/integrations', signal, parse: parseIntegrations }),
    putIntegrations: (value) =>
      api.request({ method: 'PUT', path: '/integrations', body: { items: value.items, alert_history_days: value.alertHistoryDays }, parse: parseIntegrations }),
  };
}

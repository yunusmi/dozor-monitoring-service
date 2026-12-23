// Imports the app foundation by its internal paths, not through app/public (see messages.ts of this feature).
import type { useApi } from '../../app/services';
import { parseAgentsAnswer, parseSecretsAnswer } from './contract';
import type { NoticeBannerProps } from './Banners';

/**
 * X8, the degradation of what Dozor depends on, as banners on the overview (BUSINESS_LOGIC 13): which signal of the API feeds which banner.
 *
 *   agent offline     GET /agents (contract `agentsList`; unrestricted scope only, T-144): `status: "offline"` with a `last_seen_at`. An agent that has never connected
 *                     is not an outage (it is still being set up, O4) and gets no banner. GAP: the API has no count of the checks
 *                     behind one agent (the banner says "the checks behind it" without a number).
 *   secret expiring   GET /secrets (contract `secretsList`, admin with unrestricted scope): `ca_expires_at` within `secretWithinDays`, or past; the
 *                     text counts `used_by`. GAP: `used_by` holds check ids, not names, so the checks are counted, not named.
 *   channel refuses   GET /telegram/problems (registered by T-300; enabled channels only, T-363; read only by members with the whole
 *                     company in scope: channels are company-wide data like GET /channels, T-303 review): `{items}`, at most 100, oldest problem first, each `channel_id`, `name`, `problem`, `since`, `queued`
 *                     and `expires_in_min` (null when nothing is queued). The contract is `telegram.problems` of
 *                     @dozor/contracts/telegram (`ChatProblemView`, moved there from the API by T-301); it is still read by hand here,
 *                     more tolerant than that schema (only contract.ts of this feature imports the contracts): an item missing a field is
 *                     skipped, never shown half-read; a problem kind this client does not know (not in `CHAT_PROBLEM_KINDS`) is still
 *                     shown, with a general text. The answer has no chat id or token, and none is ever shown.
 *   no channel        GET /channels (contract `channelsList`, a plain array of at most 500; read by members with the whole company in
 *                     scope, like the Telegram problems): no channel, or none `enabled` -> one banner, BUSINESS_LOGIC 13 «нет каналов
 *                     → предупреждение "о сбое никто не узнает"» (T-375 D10: an incident of a fresh company paged nobody while the
 *                     panel said nothing). A row that does not say `enabled: false` counts as enabled: the banner says "nobody" only
 *                     when the answer says it of every channel. GAP: personal contacts of the people paged (the worker's
 *                     person_without_contact) are not readable through the API, so they are not part of this signal.
 *   new version       GAP: no endpoint tells the version of Dozor or what changed; not wired.
 *
 * Parameters (one place to change, passed explicitly by the screen):
 *   `secretWithinDays` how early an expiring secret is shown: 14 days, like the SSL warning of the API (`ssl_expiring`); the owner
 *                      accepted this for T-343 on 2026-12-20 (T-368). The 20 days left of the mockup are sample data only.
 *   `maxAgents`        how many agent banners are shown before the rest is counted in one line.
 *   `maxChannels`      how many Telegram banners are shown before the rest is counted in one line (the mockup shows one).
 */
export interface NoticeParams {
  readonly secretWithinDays: number;
  readonly maxAgents: number;
  readonly maxChannels: number;
}
export const INTERIM_NOTICE_PARAMS: NoticeParams = { secretWithinDays: 14, maxAgents: 3, maxChannels: 3 };

export interface AgentSignal {
  readonly id: string;
  readonly name: string;
  readonly envIds: readonly string[];
  readonly lastSeenAt: string | null;
  /** `online` or `offline`; a status of a newer server stays a string and is not read as offline. */
  readonly status: string;
}

export interface SecretSignal {
  readonly id: string;
  readonly name: string;
  /** The earliest end of validity of a CA bundle; null for other types or when unreadable. */
  readonly caExpiresAt: string | null;
  /** How many checks use it. */
  readonly usedBy: number;
}

/** A Telegram channel whose chat refuses messages (GET /telegram/problems). */
export interface ChannelProblemSignal {
  readonly channelId: string;
  readonly name: string;
  /** `bot_removed`, `no_rights`, `chat_not_found`, `topic_not_found`, `chat_migrated`, `bot_token_invalid`; a newer kind stays a string. */
  readonly problem: string;
  /** Telegram deliveries of the channel still waiting in the queue. */
  readonly queued: number;
  /** Minutes until the oldest of them expires; null when none waits. */
  readonly expiresInMin: number | null;
}

/** The notification channels of the company (GET /channels), counted. */
export interface ChannelsSignal {
  /** Every channel listed. */
  readonly total: number;
  /** Those not said to be off (`enabled` is not `false`). */
  readonly enabled: number;
}

export interface NoticeSource {
  agents(signal: AbortSignal): Promise<readonly AgentSignal[]>;
  secrets(signal: AbortSignal): Promise<readonly SecretSignal[]>;
  telegram(signal: AbortSignal): Promise<readonly ChannelProblemSignal[]>;
  channels(signal: AbortSignal): Promise<ChannelsSignal>;
}

type AgentNotice = Extract<NoticeBannerProps, { kind: 'agent' }>;
type SecretNotice = Extract<NoticeBannerProps, { kind: 'secret' }>;
type ChannelNotice = Extract<NoticeBannerProps, { kind: 'channel' }>;
type NoChannelNotice = Extract<NoticeBannerProps, { kind: 'nochannel' }>;

/**
 * BUSINESS_LOGIC 13: the warning that an alert reaches no company channel. Null while some channel may deliver; a count that is not a
 * whole number reads as unknown and shows nothing (the warning is never raised on a guess).
 */
export function noChannelNotice(channels: ChannelsSignal): NoChannelNotice | null {
  const { total, enabled } = channels;
  if (!Number.isSafeInteger(total) || !Number.isSafeInteger(enabled) || total < 0 || enabled < 0 || enabled > total) return null;
  return enabled === 0 ? { kind: 'nochannel', total } : null;
}

const MINUTE = 60_000;
const DAY = 86_400_000;

/**
 * Agents that went offline, of the environment in view (`envId` null: every one), longest outage first; the first `max` get a banner,
 * the rest are counted. A time that is not one cannot say how long the agent is away: such an agent is left out here (the agents page
 * still lists it).
 */
export function agentNotices(agents: readonly AgentSignal[], envId: string | null, now: number, max: number): { shown: AgentNotice[]; more: number } {
  const offline = agents
    .filter((a) => a.status === 'offline' && a.lastSeenAt !== null && (envId === null || a.envIds.includes(envId)))
    .map((a) => ({ a, seen: Date.parse(a.lastSeenAt ?? '') }))
    .filter((x) => Number.isFinite(x.seen))
    .sort((x, y) => x.seen - y.seen || (x.a.name < y.a.name ? -1 : 1));
  const limit = Math.max(0, Math.floor(max));
  const shown = offline.slice(0, limit).map(({ a, seen }): AgentNotice => ({ kind: 'agent', name: a.name, minutes: Math.max(0, Math.floor((now - seen) / MINUTE)), checks: null }));
  return { shown, more: offline.length - shown.length };
}

/** CA secrets that expire within `withinDays` or have expired, soonest first. `days`: whole days left, at least 1 while still valid, 0 once expired. */
export function secretNotices(secrets: readonly SecretSignal[], now: number, withinDays: number): SecretNotice[] {
  return secrets
    .map((s) => ({ s, at: s.caExpiresAt === null ? Number.NaN : Date.parse(s.caExpiresAt) }))
    .filter((x) => Number.isFinite(x.at) && x.at - now <= withinDays * DAY)
    .sort((x, y) => x.at - y.at || (x.s.name < y.s.name ? -1 : 1))
    .map(({ s, at }): SecretNotice => {
      const left = at - now;
      return { kind: 'secret', name: s.name, days: left <= 0 ? 0 : Math.max(1, Math.floor(left / DAY)), checks: s.usedBy };
    });
}

/**
 * Telegram channels whose chat refuses messages, in the order of the API (oldest problem first); the first `max` get a banner, the
 * rest are counted. A channel listed twice gets one banner.
 */
export function channelNotices(problems: readonly ChannelProblemSignal[], max: number): { shown: ChannelNotice[]; more: number } {
  const seen = new Set<string>();
  const unique = problems.filter((p) => {
    if (seen.has(p.channelId)) return false;
    seen.add(p.channelId);
    return true;
  });
  const limit = Number.isFinite(max) ? Math.max(0, Math.floor(max)) : 0;
  const shown = unique.slice(0, limit).map((p): ChannelNotice => ({ kind: 'channel', channelId: p.channelId, name: p.name, problem: p.problem, queued: p.queued, minutes: p.expiresInMin }));
  return { shown, more: unique.length - shown.length };
}

/** The longest list GET /telegram/problems answers, and the limits of its fields (`text(120)` for the name). */
export const MAX_TELEGRAM_PROBLEMS = 100;
const NAME_MAX = 120;
const PROBLEM_MAX = 64;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

const isCount = (v: unknown): v is number => typeof v === 'number' && Number.isSafeInteger(v) && v >= 0;

function readTelegramProblem(raw: unknown): ChannelProblemSignal | null {
  if (typeof raw !== 'object' || raw === null) return null;
  const { channel_id: channelId, name, problem, queued, expires_in_min: expires } = raw as Record<string, unknown>;
  if (typeof channelId !== 'string' || !UUID.test(channelId)) return null;
  if (typeof name !== 'string' || name.trim() === '') return null;
  if (typeof problem !== 'string' || problem === '' || problem.length > PROBLEM_MAX) return null;
  if (!isCount(queued)) return null;
  if (expires !== null && !isCount(expires)) return null;
  return { channelId, name: name.trim().slice(0, NAME_MAX), problem, queued, expiresInMin: expires };
}

/** `GET /telegram/problems`: a page `{items}`. Not a page is an error (the query keeps the last good data); unreadable items are skipped. */
export function readTelegramProblems(raw: unknown): ChannelProblemSignal[] {
  if (typeof raw !== 'object' || raw === null || !('items' in raw) || !Array.isArray(raw.items)) throw new TypeError('telegram problems: the answer has no items');
  const out: ChannelProblemSignal[] = [];
  for (const item of (raw.items as unknown[]).slice(0, MAX_TELEGRAM_PROBLEMS)) {
    const read = readTelegramProblem(item);
    if (read !== null) out.push(read);
  }
  return out;
}

/** The longest list GET /channels answers (contract `channelsList`: `list(Channel, 500)`). */
export const MAX_CHANNELS = 500;

/**
 * `GET /channels`: a plain array. Not an array, or longer than the contract allows, is an error (the query keeps the last good data and
 * no banner is raised on it). Only `enabled` is read: a row that does not say `false` (a row of a newer server, a malformed one) counts
 * as enabled, so that a doubt never turns into "nobody learns of an outage".
 */
export function readChannels(raw: unknown): ChannelsSignal {
  if (!Array.isArray(raw)) throw new TypeError('channels: the answer is not a list');
  const rows = raw as unknown[];
  if (rows.length > MAX_CHANNELS) throw new TypeError('channels: the answer is longer than the contract allows');
  const off = rows.filter((row) => typeof row === 'object' && row !== null && (row as Record<string, unknown>)['enabled'] === false).length;
  return { total: rows.length, enabled: rows.length - off };
}

function readAgents(raw: unknown): AgentSignal[] {
  const rows = parseAgentsAnswer(raw);
  if (rows === null) throw new TypeError('agents: the answer does not match the contract');
  return rows.map((a) => ({ id: a.id, name: a.name, envIds: a.env_ids, lastSeenAt: a.last_seen_at, status: a.status }));
}

function readSecrets(raw: unknown): SecretSignal[] {
  const rows = parseSecretsAnswer(raw);
  if (rows === null) throw new TypeError('secrets: the answer does not match the contract');
  return rows.map((s) => ({ id: s.id, name: s.name, caExpiresAt: s.ca_expires_at ?? null, usedBy: s.used_by.length }));
}

export function createHttpNoticeSource(api: ReturnType<typeof useApi>): NoticeSource {
  return {
    agents: (signal) => api.request({ path: '/agents', signal, parse: readAgents }),
    secrets: (signal) => api.request({ path: '/secrets', signal, parse: readSecrets }),
    telegram: (signal) => api.request({ path: '/telegram/problems', signal, parse: readTelegramProblems }),
    channels: (signal) => api.request({ path: '/channels', signal, parse: readChannels }),
  };
}

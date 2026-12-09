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
 *   channel refuses   GAP: GET /api/v1/telegram/problems exists in the API code but is not registered (T-300) and is not in the
 *                     contracts; not wired, no banner is invented.
 *   new version       GAP: no endpoint tells the version of Dozor or what changed; not wired.
 *
 * Interim parameters (open product questions, one place to change, passed explicitly by the screen):
 *   `secretWithinDays` how early an expiring secret is shown (the mockup shows 20 days left; SSL checks warn at 14 by default).
 *   `maxAgents`        how many agent banners are shown before the rest is counted in one line.
 */
export interface NoticeParams {
  readonly secretWithinDays: number;
  readonly maxAgents: number;
}
export const INTERIM_NOTICE_PARAMS: NoticeParams = { secretWithinDays: 30, maxAgents: 3 };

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

export interface NoticeSource {
  agents(signal: AbortSignal): Promise<readonly AgentSignal[]>;
  secrets(signal: AbortSignal): Promise<readonly SecretSignal[]>;
}

type AgentNotice = Extract<NoticeBannerProps, { kind: 'agent' }>;
type SecretNotice = Extract<NoticeBannerProps, { kind: 'secret' }>;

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
  };
}

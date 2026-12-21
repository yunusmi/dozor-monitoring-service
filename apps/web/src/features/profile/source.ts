import { CLIENT_DEVICE, CLIENT_ME, CLIENT_PAIRING, CLIENT_RULE, CLIENT_TELEGRAM_LINK, PERSONAL_RULE_LIMITS } from './contract';
import { isApiError, parseShift, type ShiftState, type useApi } from '../../app/public';

/**
 * API of X1 = `packages/contracts/src/me` (GET/PATCH /me, POST /me/pairing-code, GET/PUT /me/notification-rules, GET /me/devices,
 * DELETE /me/devices/{id}, POST /me/telegram/link); paths are relative to the api base.
 * ASSUMPTIONS, one place to change:
 *  - The pairing code lives until `expires_at` of the answer (at most PAIRING_MAX_MS). An answer without it (the field is optional),
 *    or with one that is not ahead of this clock (a fast client clock), is treated as valid for PAIRING_TTL_MS from the moment it arrives. The code is dropped
 *    after that, on leaving the page and on a new request. The Telegram link is handled the same way (TELEGRAM_LINK_TTL_MS / _MAX_MS).
 *  - The contract has no list of a person's contacts (whether Telegram is linked, to which account): X1 offers the link and says what
 *    a new link does, it does not claim a state it cannot read. Devices have no model name (the table stores none): the platform is shown.
 *  - The contract has no "am I on call now". `GET /me/shift` -> `{ on_shift: boolean, until: string | null }` is ASSUMED (a view over the schedules).
 *    An answer that is missing or unreadable means "not on shift": desktop notifications then stay silent (fails closed).
 *  - Snooze of a person (Q-40: mutes only the non-critical notifications of that person) is kept in this browser for the desktop channel
 *    (app/shell/desktop.ts); the server side belongs to the notifier (T-045), nothing is sent here.
 *  - Sessions of the account (`GET /me/sessions`) are the page of features/auth (T-036), not repeated here.
 */
export const PAIRING_TTL_MS = 5 * 60_000;

export interface ProfileMe {
  readonly id: string;
  readonly email: string;
  readonly name: string | null;
  readonly locale: 'ru' | 'en';
  readonly timezone: string;
  readonly mfaEnabled: boolean;
}

export interface ProfilePatch {
  readonly name?: string;
  readonly timezone?: string;
  readonly locale?: 'ru' | 'en';
}

export const PERSONAL_CHANNELS = ['push', 'telegram', 'email'] as const;
export type PersonalChannel = (typeof PERSONAL_CHANNELS)[number];
export const isPersonalChannel = (value: string): value is PersonalChannel => PERSONAL_CHANNELS.some((c) => c === value);
export const RULE_SEVERITIES = ['critical', 'warning'] as const;
export type RuleSeverity = (typeof RULE_SEVERITIES)[number];

/** Q-52 limits of a personal rule (the API refuses more on save). */
export const RULE_LIMITS = PERSONAL_RULE_LIMITS;

export interface PersonalRule {
  readonly severity: RuleSeverity;
  /** `channel` is a string: a newer server may name a channel this client does not know (shown as «другой канал», never edited). */
  readonly steps: readonly { readonly channel: string; readonly delaySeconds: number }[];
  /** `timezone` is kept as the server sent it: X1 does not edit it, a save sends it back unchanged. */
  readonly quietHours: { readonly from: string; readonly to: string; readonly timezone?: string } | null;
  readonly onlyOnShift: boolean;
}

export interface PersonalRules {
  readonly rules: readonly PersonalRule[];
  /**
   * M5 «Recovery»: whether recovery messages reach the person when they were paged. null: the server does not report the switch (an
   * API of before T-392); the switch is then hidden and never sent, so nothing pretends to be stored.
   */
  readonly recovery: boolean | null;
  /**
   * Rules or parts of rules this client cannot show faithfully or send back (an unknown severity or channel, a delay or a time out of
   * the contract). A PUT replaces the whole set, so with any of them the editor stays closed: saving would drop what it cannot read.
   */
  readonly unreadable: number;
}

export interface RulesWrite {
  readonly rules: readonly PersonalRule[];
  /** Sent only when the server reported the switch. */
  readonly recovery?: boolean;
}

/** The shift answer and its reader are shared with the shell's desktop alerts (app/shell/desktop.ts). */
export { parseShift };
export type { ShiftState };

export interface Pairing {
  readonly payload: string;
  /** Epoch ms from `expires_at`; null when the server sent none or it does not read as a time. */
  readonly expiresAt: number | null;
}

export interface PushDevice {
  readonly id: string;
  /** `ios`, `android`, `web`, or a platform of a newer server (shown as «другое устройство»). */
  readonly platform: string;
  readonly criticalAllowed: boolean;
  /** Epoch ms, or null. */
  readonly lastSeenAt: number | null;
}

export interface TelegramLink {
  /** `https://t.me/<bot>?start=<code>`: a bearer credential until used. Kept only in the state of the card that asked for it. */
  readonly url: string;
  /** Epoch ms from `expires_at`; null when it does not read as a time. */
  readonly expiresAt: number | null;
}

export interface ProfileSource {
  loadMe(signal: AbortSignal): Promise<ProfileMe>;
  /** PATCH is idempotent (the same values again change nothing), so no Idempotency-Key. */
  updateMe(patch: ProfilePatch): Promise<ProfileMe>;
  loadRules(signal: AbortSignal): Promise<PersonalRules>;
  /** PUT replaces the whole set; idempotent, so no Idempotency-Key. */
  saveRules(write: RulesWrite): Promise<PersonalRules>;
  /** The raw payload of the QR code and its end of life. Never stored by the caller beyond its short life. */
  createPairing(signal: AbortSignal): Promise<Pairing>;
  loadShift(signal: AbortSignal): Promise<ShiftState>;
  loadDevices(signal: AbortSignal): Promise<readonly PushDevice[]>;
  /** Resolves when the device is gone, also when it was gone already (404): the person wanted it gone. */
  removeDevice(id: string): Promise<void>;
  createTelegramLink(signal: AbortSignal): Promise<TelegramLink>;
}

export function parseMe(raw: unknown): ProfileMe {
  const parsed = CLIENT_ME.safeParse(raw);
  if (!parsed.success) throw new TypeError('profile: unreadable account');
  const m = parsed.data;
  return { id: m.id, email: m.email, name: m.name, locale: m.locale === 'en' ? 'en' : 'ru', timezone: m.timezone, mfaEnabled: m.mfa_enabled };
}

const CLOCK = /^([01]\d|2[0-3]):[0-5]\d$/;
/** The contract range of a step delay (the schemas stay wider than Q-52 so old rows parse). */
const MAX_STORED_DELAY_S = 86_400;
const isSeverity = (value: string): value is RuleSeverity => RULE_SEVERITIES.some((s) => s === value);

/** Does the rule hold only what X1 can show and send back unchanged? */
export function isEditableRule(rule: PersonalRule): boolean {
  const q = rule.quietHours;
  return (
    rule.steps.length >= 1 &&
    rule.steps.every((s) => isPersonalChannel(s.channel) && Number.isInteger(s.delaySeconds) && s.delaySeconds >= 0 && s.delaySeconds <= MAX_STORED_DELAY_S) &&
    (q === null || (CLOCK.test(q.from) && CLOCK.test(q.to)))
  );
}

export function parseRules(raw: unknown): PersonalRules {
  const list = typeof raw === 'object' && raw !== null && 'rules' in raw ? raw.rules : null;
  if (!Array.isArray(list)) throw new TypeError('profile: the answer is not a list');
  const recovery = typeof raw === 'object' && raw !== null && 'recovery' in raw && typeof raw.recovery === 'boolean' ? raw.recovery : null;
  const rules: PersonalRule[] = [];
  let unreadable = 0;
  const seen = new Set<string>();
  for (const item of list as unknown[]) {
    const parsed = CLIENT_RULE.safeParse(item);
    const severity = parsed.success ? parsed.data.severity : '';
    // a second rule of one severity cannot be stored (primary key); one in an answer is not this server's: not editable
    if (!parsed.success || !isSeverity(severity) || seen.has(severity)) {
      unreadable += 1;
      continue;
    }
    const r = parsed.data;
    seen.add(severity);
    const q = r.quiet_hours;
    const rule: PersonalRule = {
      severity,
      steps: r.steps.map((s) => ({ channel: s.channel, delaySeconds: s.delay_s })),
      quietHours: q === null ? null : { from: q.from, to: q.to, ...(q.timezone === undefined ? {} : { timezone: q.timezone }) },
      onlyOnShift: r.only_on_shift,
    };
    if (!isEditableRule(rule)) unreadable += 1;
    rules.push(rule);
  }
  return { rules, recovery, unreadable };
}

/** The body of PUT /me/notification-rules: the contract shape, `recovery` only when given. */
export function rulesBody(write: RulesWrite): Record<string, unknown> {
  return {
    rules: write.rules.map((r) => ({
      severity: r.severity,
      steps: r.steps.map((s) => ({ channel: s.channel, delay_s: s.delaySeconds })),
      quiet_hours: r.quietHours === null ? null : { from: r.quietHours.from, to: r.quietHours.to, ...(r.quietHours.timezone === undefined ? {} : { timezone: r.quietHours.timezone }) },
      only_on_shift: r.onlyOnShift,
    })),
    ...(write.recovery === undefined ? {} : { recovery: write.recovery }),
  };
}

export function parsePairing(raw: unknown): Pairing {
  const parsed = CLIENT_PAIRING.safeParse(raw);
  if (!parsed.success) throw new TypeError('profile: unreadable pairing answer');
  const at = parsed.data.expires_at === undefined ? Number.NaN : Date.parse(parsed.data.expires_at);
  return { payload: parsed.data.qr_payload, expiresAt: Number.isFinite(at) ? at : null };
}

/** A device without an id cannot be removed, so it is not listed; the rest is read leniently (an unknown platform stays visible). */
export function parseDevices(raw: unknown): PushDevice[] {
  if (!Array.isArray(raw)) throw new TypeError('profile: the devices answer is not a list');
  const devices: PushDevice[] = [];
  for (const item of raw as unknown[]) {
    const parsed = CLIENT_DEVICE.safeParse(item);
    if (!parsed.success) continue;
    const d = parsed.data;
    const seen = d.last_seen_at === null ? Number.NaN : Date.parse(d.last_seen_at);
    devices.push({ id: d.id, platform: d.platform, criticalAllowed: d.critical_allowed, lastSeenAt: Number.isFinite(seen) ? seen : null });
  }
  return devices;
}

/**
 * The only form of link X1 opens: the shared bot of `me.telegram.link` (t.me, a bot username, a start code of base64url). Anything
 * else (another host, a `javascript:` URL, extra parameters) is refused, never rendered as a link.
 */
const TELEGRAM_LINK = /^https:\/\/t\.me\/[A-Za-z0-9_]{5,32}\?start=[A-Za-z0-9_-]{1,64}$/;

export function parseTelegramLink(raw: unknown): TelegramLink {
  const parsed = CLIENT_TELEGRAM_LINK.safeParse(raw);
  if (!parsed.success || !TELEGRAM_LINK.test(parsed.data.url)) throw new TypeError('profile: unreadable Telegram link');
  const at = Date.parse(parsed.data.expires_at);
  return { url: parsed.data.url, expiresAt: Number.isFinite(at) ? at : null };
}

/**
 * Longest life accepted from `expires_at`: the server's own life of a code (10 minutes, apps/api auth settings `pairingMs`). A client
 * clock that runs slow would otherwise keep a code on the screen long after the server dropped it.
 */
export const PAIRING_MAX_MS = 10 * 60_000;

/** The Telegram link: the same rule with the server's life of a link (INTERIM TELEGRAM_LINK_TTL_MS of apps/api telegram, 10 minutes). */
export const TELEGRAM_LINK_TTL_MS = 5 * 60_000;
export const TELEGRAM_LINK_MAX_MS = 10 * 60_000;

/**
 * The end of life of a credential that arrived at `now` (the client clock). `expiresAt` is the SERVER's clock, so it is only a hint:
 *  - none, or one that is not ahead of `now` (a client clock that runs 10+ minutes fast would read every new code as expired and break
 *    it for good): now + ttl, shorter than the server's life, so the shown code is never older than the server allows;
 *  - otherwise `expiresAt`, cut to now + max (a slow client clock).
 */
export function credentialDeadline(expiresAt: number | null, now: number, ttl: number, max: number): number {
  if (expiresAt === null || expiresAt <= now) return now + ttl;
  return Math.min(expiresAt, now + max);
}

export function pairingDeadline(pairing: Pairing, now: number): number {
  return credentialDeadline(pairing.expiresAt, now, PAIRING_TTL_MS, PAIRING_MAX_MS);
}

export function telegramDeadline(link: TelegramLink, now: number): number {
  return credentialDeadline(link.expiresAt, now, TELEGRAM_LINK_TTL_MS, TELEGRAM_LINK_MAX_MS);
}

/** A 404 of a removal: the device is gone already, which is what the person asked for. */
const isGone = (error: unknown): boolean => isApiError(error) && error.status === 404;

export function createHttpProfileSource(api: ReturnType<typeof useApi>): ProfileSource {
  return {
    loadMe: (signal) => api.request({ path: '/me', signal, parse: parseMe }),
    updateMe: (patch) =>
      api.request({
        method: 'PATCH',
        path: '/me',
        body: { ...(patch.name === undefined ? {} : { name: patch.name }), ...(patch.timezone === undefined ? {} : { timezone: patch.timezone }), ...(patch.locale === undefined ? {} : { locale: patch.locale }) },
        parse: parseMe,
      }),
    loadRules: (signal) => api.request({ path: '/me/notification-rules', signal, parse: parseRules }),
    saveRules: (write) => api.request({ method: 'PUT', path: '/me/notification-rules', body: rulesBody(write), parse: parseRules }),
    createPairing: (signal) => api.request({ method: 'POST', path: '/me/pairing-code', idempotencyKey: api.newIdempotencyKey(), signal, parse: parsePairing }),
    loadShift: (signal) => api.request({ path: '/me/shift', signal, parse: parseShift }),
    loadDevices: (signal) => api.request({ path: '/me/devices', signal, parse: parseDevices }),
    removeDevice: async (id) => {
      try {
        await api.request({ method: 'DELETE', path: `/me/devices/${encodeURIComponent(id)}`, parse: () => undefined });
      } catch (error) {
        if (!isGone(error)) throw error;
      }
    },
    createTelegramLink: (signal) => api.request({ method: 'POST', path: '/me/telegram/link', idempotencyKey: api.newIdempotencyKey(), signal, parse: parseTelegramLink }),
  };
}

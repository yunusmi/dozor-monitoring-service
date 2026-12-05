import { CLIENT_ME, CLIENT_PAIRING, CLIENT_RULE } from './contract';
import { parseShift, type ShiftState, type useApi } from '../../app/public';

/**
 * API of X1 = `packages/contracts/src/me` (GET/PATCH /me, POST /me/pairing-code, GET /me/notification-rules); paths are relative to the api base.
 * ASSUMPTIONS, one place to change:
 *  - The pairing code lives until `expires_at` of the answer (at most PAIRING_MAX_MS). An answer without it (the field is optional),
 *    or with one that is not ahead of this clock (a fast client clock), is treated as valid for PAIRING_TTL_MS from the moment it arrives. The code is dropped
 *    after that, on leaving the page and on a new request.
 *  - The contract has no list of a person's contacts (Telegram, phone) and no list of paired phones: X1 shows the e-mail of the account and the
 *    personal rules; the "Подключено: ..." line of the mockup is not shown until `GET /me/devices` exists.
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

export interface PersonalRule {
  readonly severity: 'warning' | 'critical';
  readonly steps: readonly { readonly channel: string; readonly delaySeconds: number }[];
  readonly quietHours: { readonly from: string; readonly to: string } | null;
  readonly onlyOnShift: boolean;
}

/** The shift answer and its reader are shared with the shell's desktop alerts (app/shell/desktop.ts). */
export { parseShift };
export type { ShiftState };

export interface Pairing {
  readonly payload: string;
  /** Epoch ms from `expires_at`; null when the server sent none or it does not read as a time. */
  readonly expiresAt: number | null;
}

export interface ProfileSource {
  loadMe(signal: AbortSignal): Promise<ProfileMe>;
  /** PATCH is idempotent (the same values again change nothing), so no Idempotency-Key. */
  updateMe(patch: ProfilePatch): Promise<ProfileMe>;
  loadRules(signal: AbortSignal): Promise<readonly PersonalRule[]>;
  /** The raw payload of the QR code and its end of life. Never stored by the caller beyond its short life. */
  createPairing(signal: AbortSignal): Promise<Pairing>;
  loadShift(signal: AbortSignal): Promise<ShiftState>;
}

export function parseMe(raw: unknown): ProfileMe {
  const parsed = CLIENT_ME.safeParse(raw);
  if (!parsed.success) throw new TypeError('profile: unreadable account');
  const m = parsed.data;
  return { id: m.id, email: m.email, name: m.name, locale: m.locale === 'en' ? 'en' : 'ru', timezone: m.timezone, mfaEnabled: m.mfa_enabled };
}

export function parseRules(raw: unknown): PersonalRule[] {
  const list = typeof raw === 'object' && raw !== null && 'rules' in raw ? raw.rules : null;
  if (!Array.isArray(list)) throw new TypeError('profile: the answer is not a list');
  const rules: PersonalRule[] = [];
  for (const item of list as unknown[]) {
    const parsed = CLIENT_RULE.safeParse(item);
    if (!parsed.success) continue;
    const r = parsed.data;
    if (r.severity !== 'warning' && r.severity !== 'critical') continue;
    rules.push({
      severity: r.severity,
      steps: r.steps.map((s) => ({ channel: s.channel, delaySeconds: s.delay_s })),
      quietHours: r.quiet_hours === null ? null : { from: r.quiet_hours.from, to: r.quiet_hours.to },
      onlyOnShift: r.only_on_shift,
    });
  }
  return rules;
}

export function parsePairing(raw: unknown): Pairing {
  const parsed = CLIENT_PAIRING.safeParse(raw);
  if (!parsed.success) throw new TypeError('profile: unreadable pairing answer');
  const at = parsed.data.expires_at === undefined ? Number.NaN : Date.parse(parsed.data.expires_at);
  return { payload: parsed.data.qr_payload, expiresAt: Number.isFinite(at) ? at : null };
}

/**
 * Longest life accepted from `expires_at`: the server's own life of a code (10 minutes, apps/api auth settings `pairingMs`). A client
 * clock that runs slow would otherwise keep a code on the screen long after the server dropped it.
 */
export const PAIRING_MAX_MS = 10 * 60_000;

/**
 * The end of life of a code that arrived at `now` (the client clock). `expires_at` is the SERVER's clock, so it is only a hint:
 *  - none, or one that is not ahead of `now` (a client clock that runs 10+ minutes fast would read every new code as expired and break
 *    pairing for good): now + PAIRING_TTL_MS, shorter than the server's life, so the shown code is never older than the server allows;
 *  - otherwise `expires_at`, cut to now + PAIRING_MAX_MS (a slow client clock).
 */
export function pairingDeadline(pairing: Pairing, now: number): number {
  if (pairing.expiresAt === null || pairing.expiresAt <= now) return now + PAIRING_TTL_MS;
  return Math.min(pairing.expiresAt, now + PAIRING_MAX_MS);
}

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
    createPairing: (signal) => api.request({ method: 'POST', path: '/me/pairing-code', idempotencyKey: api.newIdempotencyKey(), signal, parse: parsePairing }),
    loadShift: (signal) => api.request({ path: '/me/shift', signal, parse: parseShift }),
  };
}

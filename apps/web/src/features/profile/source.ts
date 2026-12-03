import { toClient } from '@dozor/contracts/common';
import { Me, PairingCode, UserRule } from '@dozor/contracts/me';
import type { useApi } from '../../app/public';

/**
 * API of X1 = `packages/contracts/src/me` (GET/PATCH /me, POST /me/pairing-code, GET /me/notification-rules); paths are relative to the api base.
 * ASSUMPTIONS, one place to change:
 *  - The pairing code (`qr_payload`) has no expiry in the contract. The screen treats it as valid for PAIRING_TTL_MS from the moment the
 *    answer arrives (the server must accept it at least that long, please confirm) and drops it after that, on leaving the page and on a new request.
 *  - The contract has no list of a person's contacts (Telegram, phone) and no list of paired phones: X1 shows the e-mail of the account and the
 *    personal rules; the "Подключено: ..." line of the mockup is not shown until `GET /me/devices` exists.
 *  - The contract has no "am I on call now". `GET /me/shift` -> `{ on_shift: boolean, until: string | null }` is ASSUMED (a view over the schedules).
 *    An answer that is missing or unreadable means "not on shift": desktop notifications then stay silent (fails closed).
 *  - Snooze of a person (Q-40: mutes only the non-critical notifications of that person) is kept in this browser for the desktop channel
 *    (notify.ts); the server side belongs to the notifier (T-045), nothing is sent here.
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

export interface ShiftState {
  readonly onShift: boolean;
  /** ISO time the shift ends, when known. */
  readonly until: string | null;
}

export interface ProfileSource {
  loadMe(signal: AbortSignal): Promise<ProfileMe>;
  /** PATCH is idempotent (the same values again change nothing), so no Idempotency-Key. */
  updateMe(patch: ProfilePatch): Promise<ProfileMe>;
  loadRules(signal: AbortSignal): Promise<readonly PersonalRule[]>;
  /** The raw payload of the QR code. Never stored by the caller beyond its short life. */
  createPairing(signal: AbortSignal): Promise<string>;
  loadShift(signal: AbortSignal): Promise<ShiftState>;
}

const CLIENT_ME = toClient(Me);
const CLIENT_RULE = toClient(UserRule('res'));
const CLIENT_PAIRING = toClient(PairingCode);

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

export function parsePairing(raw: unknown): string {
  const parsed = CLIENT_PAIRING.safeParse(raw);
  if (!parsed.success) throw new TypeError('profile: unreadable pairing answer');
  return parsed.data.qr_payload;
}

/** Fails closed: anything but a clear `on_shift: true` is "not on shift". */
export function parseShift(raw: unknown): ShiftState {
  if (typeof raw !== 'object' || raw === null) return { onShift: false, until: null };
  const r = raw as { on_shift?: unknown; until?: unknown };
  const until = typeof r.until === 'string' && !Number.isNaN(Date.parse(r.until)) ? r.until : null;
  return { onShift: r.on_shift === true, until: r.on_shift === true ? until : null };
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

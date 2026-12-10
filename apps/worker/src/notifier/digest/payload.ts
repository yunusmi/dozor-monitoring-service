// Payloads of the outbox rows of the scheduled sends (T-328), all of kind `notify`:
//
//   source digest          the daily digest of a company (jobs/digest): its content, as of the slot, for the channels routed to `digest`
//   source shift_reminder  24 h before a shift (jobs/reminders): one row per person and shift
//   source slo_burn        a critical burn alert of an SLO (jobs/slo-burn): one row per SLO, rule and bucket
//
// Every producer builds its payload through these schemas, and the delivery (T-340) reads it through `readScheduledMessage`, so writer and
// reader cannot drift apart. A row that does not match fails at once (never retried, never guessed at). No payload is ever logged.
//
// The digest carries its content: it is the state of the company at the slot, not at the send. Names in it are names of environments,
// services and certificate hosts of the company (no personal data); everything is bounded. The reminder and the burn alert carry ids and
// numbers only: the person's contacts, language and zone, the schedule's and the SLO's names are read at send time.
import { DIGEST_SECTIONS } from '@dozor/core/notify';
import { z } from 'zod';
// From the module that defines them, never from ../core/payload.ts: core/payload.ts reads the schemas of this file (T-340), so an import
// of it here would be a cycle (see ../oncall/instants.ts).
import { DECISION_AT_MAX, DECISION_AT_MIN } from '../oncall/instants.ts';
import { BURN_AUDIENCES, CRITICAL_BURN_RULES, DIGEST_MAX_ENVS, DIGEST_MAX_NAMES, DIGEST_MAX_SLO_WARNINGS, WARNING_BURN_RULES } from './params.ts';

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const uuid = z.string().regex(UUID);
const instant = z.number().int().min(DECISION_AT_MIN).max(DECISION_AT_MAX);
const count = z.number().int().min(0).max(Number.MAX_SAFE_INTEGER);
/** A name of the company's data (environment, service, SLO: at most 120 characters in the database). */
const name = z.string().min(1).max(120);
/** A burn rate: (bad / total) / (1 - target); at most 100 000 for a target of 99.999%. */
const rate = z.number().min(0).max(1_000_000);
const factor = z.number().min(0.001).max(1_000_000);
const windowMs = z.number().int().min(60_000).max(400 * 86_400_000);

export const DIGEST_AUDIENCE = 'digest_route';

// ---- digest ----

/** Services of a section in one environment: `down` have an open incident now; at most DIGEST_MAX_NAMES of them by name. */
export const TallySchema = z
  .strictObject({ total: count, down: count, downNames: z.array(name).max(DIGEST_MAX_NAMES) })
  .refine((t) => t.down <= t.total && t.downNames.length <= t.down, { message: 'more down than counted' });
export type Tally = z.infer<typeof TallySchema>;

/** Why a certificate needs attention: its days threshold (warning, critical), another failure (failed), no result lately (no_data). */
export const SSL_ATTENTION = ['critical', 'warning', 'failed', 'no_data'] as const;
export type SslAttention = (typeof SSL_ATTENTION)[number];

export const SslEntrySchema = z.strictObject({
  host: z.string().min(1).max(253),
  /** Days until the certificate expires (negative: expired); null when unknown. */
  daysLeft: z.number().int().min(-1_000_000).max(1_000_000).nullable(),
  level: z.enum(SSL_ATTENTION),
});
export type SslEntry = z.infer<typeof SslEntrySchema>;

/** SSL checks of one environment: `attention` need it, the first of them (soonest expiry first) listed. */
export const SslSchema = z
  .strictObject({ total: count, attention: count, entries: z.array(SslEntrySchema).max(DIGEST_MAX_NAMES) })
  .refine((s) => s.entries.length <= s.attention && s.attention <= s.total, { message: 'more attention than certificates' });
export type SslSection = z.infer<typeof SslSchema>;

/** Incidents of one environment that started in the 24 h before the slot; `open` of them are not resolved at the send. */
export const AlertsSchema = z
  .strictObject({ total: count, critical: count, open: count })
  .refine((a) => a.critical <= a.total && a.open <= a.total, { message: 'more alerts in a part than in all' });
export type AlertsSection = z.infer<typeof AlertsSchema>;

export const EnvDigestSchema = z.strictObject({
  envId: uuid,
  name,
  services: TallySchema.optional(),
  infrastructure: TallySchema.optional(),
  resources: TallySchema.optional(),
  ssl: SslSchema.optional(),
  alerts: AlertsSchema.optional(),
});
export type EnvDigest = z.infer<typeof EnvDigestSchema>;

const WARNING_RULE_IDS = WARNING_BURN_RULES.map((r) => r.id);

/** A firing warning rule of an SLO (x1 over 3 days): BUSINESS_LOGIC 8 puts it into the digest, never into a message of its own. */
export const SloWarningSchema = z
  .strictObject({ sloId: uuid, name, ruleId: z.string().min(1).max(32), windowMs, factor, rate })
  .refine((w) => WARNING_RULE_IDS.includes(w.ruleId), { message: 'not a warning rule' });
export type SloWarning = z.infer<typeof SloWarningSchema>;

export const DigestNotifySchema = z
  .strictObject({
    v: z.literal(1),
    source: z.literal('digest'),
    /** The channels of the company routed to the event `digest` (DATA_MODEL routes), resolved at send time. */
    audience: z.literal(DIGEST_AUDIENCE),
    /** The local date of the slot in `timezone` (the key of the once-only send). */
    date: z.string().regex(/^[0-9]{4}-(?:0[1-9]|1[0-2])-(?:0[1-9]|[12][0-9]|3[01])$/),
    slotAt: instant,
    timezone: z.string().min(1).max(64),
    /** The sections of the settings in canonical order; every environment has exactly these. */
    sections: z.array(z.enum(DIGEST_SECTIONS)).max(DIGEST_SECTIONS.length),
    envs: z.array(EnvDigestSchema).max(DIGEST_MAX_ENVS),
    /** Environments not listed (more than DIGEST_MAX_ENVS). */
    moreEnvs: count,
    sloWarnings: z.array(SloWarningSchema).max(DIGEST_MAX_SLO_WARNINGS),
    moreSloWarnings: count,
    /** SLOs of the company that were not evaluated (past the bound of one pass, unreadable, or refused by core). */
    sloSkipped: count,
    /** The SLO part could not be read at all (a database error): the digest goes out without it and says so. */
    sloUnavailable: z.boolean(),
  })
  .refine(
    (d) =>
      d.sections.every((s, i) => {
        const before = d.sections[i - 1];
        return before === undefined || DIGEST_SECTIONS.indexOf(before) < DIGEST_SECTIONS.indexOf(s);
      }),
    { message: 'sections are not in canonical order or repeat' },
  )
  .refine((d) => d.envs.every((e) => DIGEST_SECTIONS.every((s) => (e[s] !== undefined) === d.sections.includes(s))), {
    message: 'an environment does not have exactly the sections',
  })
  .refine((d) => !d.sloUnavailable || (d.sloWarnings.length === 0 && d.moreSloWarnings === 0 && d.sloSkipped === 0), {
    message: 'SLO numbers in a digest without the SLO part',
  });
export type DigestNotify = z.infer<typeof DigestNotifySchema>;

// ---- shift reminder ----

export const ShiftReminderSchema = z
  .strictObject({
    v: z.literal(1),
    source: z.literal('shift_reminder'),
    /** The person reminded (also the recipient): still a member at send time, or nobody is reminded. */
    userId: uuid,
    scheduleId: uuid,
    layer: z.enum(['primary', 'secondary']),
    shiftStart: instant,
    /** Exactly 24 h before the start (core remindersDue). It is in the past when the shift was made later than that or the pass came late:
     *  the reminder is written at the first pass after it, never before. */
    remindAt: instant,
  })
  .refine((r) => r.remindAt < r.shiftStart, { message: 'a reminder after the start' });
export type ShiftReminder = z.infer<typeof ShiftReminderSchema>;

// ---- SLO burn ----

const CRITICAL_RULES = new Map(CRITICAL_BURN_RULES.map((r) => [r.id, r]));

export const SloBurnSchema = z
  .strictObject({
    v: z.literal(1),
    source: z.literal('slo_burn'),
    audience: z.enum(BURN_AUDIENCES),
    sloId: uuid,
    ruleId: z.string().min(1).max(32),
    severity: z.literal('critical'),
    windowMs,
    factor,
    rate,
    bad: count,
    total: count,
    /** The start of the bucket of `windowMs` the alert belongs to (one alert per SLO, rule and bucket). */
    bucketStart: instant,
    /** The end of the counted window (a whole minute). */
    at: instant,
  })
  .refine((b) => {
    const rule = CRITICAL_RULES.get(b.ruleId);
    return rule !== undefined && rule.windowMs === b.windowMs && rule.factor === b.factor;
  }, { message: 'not a critical rule' })
  .refine((b) => b.total > 0 && b.bad <= b.total, { message: 'counts out of order' })
  .refine((b) => b.bucketStart <= b.at && b.at - b.bucketStart < b.windowMs, { message: 'the instant is not in its bucket' });
export type SloBurn = z.infer<typeof SloBurnSchema>;

// ---- builders and the reader ----

export function digestPayload(input: Omit<DigestNotify, 'v' | 'source' | 'audience'>): DigestNotify {
  return DigestNotifySchema.parse({ v: 1, source: 'digest', audience: DIGEST_AUDIENCE, ...input });
}

export function shiftReminderPayload(input: Omit<ShiftReminder, 'v' | 'source'>): ShiftReminder {
  return ShiftReminderSchema.parse({ v: 1, source: 'shift_reminder', ...input });
}

export function sloBurnPayload(input: Omit<SloBurn, 'v' | 'source' | 'severity'>): SloBurn {
  return SloBurnSchema.parse({ v: 1, source: 'slo_burn', severity: 'critical', ...input });
}

export type ScheduledMessage =
  | { readonly kind: 'digest'; readonly payload: DigestNotify }
  | { readonly kind: 'shift_reminder'; readonly payload: ShiftReminder }
  | { readonly kind: 'slo_burn'; readonly payload: SloBurn };

export const SCHEDULED_SOURCES = ['digest', 'shift_reminder', 'slo_burn'] as const;

/** The message of a `notify` row written by a scheduled send, or null when the payload is not exactly one of the three. */
export function readScheduledMessage(kind: string, payload: unknown): ScheduledMessage | null {
  if (kind !== 'notify') return null;
  const source: unknown = typeof payload === 'object' && payload !== null ? Reflect.get(payload, 'source') : undefined;
  if (source === 'digest') {
    const parsed = DigestNotifySchema.safeParse(payload);
    return parsed.success ? { kind: 'digest', payload: parsed.data } : null;
  }
  if (source === 'shift_reminder') {
    const parsed = ShiftReminderSchema.safeParse(payload);
    return parsed.success ? { kind: 'shift_reminder', payload: parsed.data } : null;
  }
  if (source === 'slo_burn') {
    const parsed = SloBurnSchema.safeParse(payload);
    return parsed.success ? { kind: 'slo_burn', payload: parsed.data } : null;
  }
  return null;
}

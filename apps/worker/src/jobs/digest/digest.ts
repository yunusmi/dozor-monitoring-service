// The daily digest (T-328, BUSINESS_LOGIC 6: "Дайджест: ежедневно в заданное время"; G3: 09:00 Europe/Moscow). Every pass looks at the
// settings of each company (digest_settings, in its scope) and, when the slot of today's local date has come (settings.ts: DST-safe,
// after the moment it was switched on, not more than maxLateMs late), gathers the content (content.ts) and writes it once per company and
// local date (scheduled_sends kind digest, key YYYY-MM-DD) with its outbox row in the same transaction. Two workers, a restart or the
// next pass of the same day write nothing more. Recipients: the channels routed to the event `digest` (DATA_MODEL routes), resolved at
// send time (T-340). A company whose settings cannot be read gets no digest and is reported (field name only).
import type { Logger } from '../../logger.ts';
import { databaseNow, type Query } from '../../notifier/core/rows.ts';
import { digestKey, sendOnce, sentBefore } from '../../notifier/digest/once.ts';
import type { BurnPolicy, DigestPolicy } from '../../notifier/digest/params.ts';
import { digestPayload } from '../../notifier/digest/payload.ts';
import { CompanyWalk, type Counts, type WalkOptions, type WalkReport } from '../../notifier/digest/walker.ts';
import { checkBurnPolicy } from '../slo-burn/burn.ts';
import { gatherDigest } from './content.ts';
import { decideDigest, readDigestSettings } from './settings.ts';

export interface DigestDeps {
  readonly policy: DigestPolicy;
  /** The minimum sample of the SLO burn warnings in the digest (the same policy as the burn alerts). */
  readonly minEvents: number;
  readonly logger: Logger;
}

/** One company: writes its digest when it is owed and was not written. Counts: off, invalid, not_due, late, before, sent. */
export async function digestCompany(query: Query, orgId: string, nowMs: number, deps: DigestDeps): Promise<Counts> {
  const rows = await query('SELECT enabled, send_time, timezone, sections, enabled_at FROM digest_settings WHERE org_id = $1', [orgId]);
  const read = readDigestSettings(rows[0]);
  if (read.state === 'off') return { off: 1 };
  if (read.state === 'invalid') {
    deps.logger.warn('digest.settings_invalid', { orgId, field: read.field });
    return { invalid: 1 };
  }
  const s = read.settings;
  const decision = decideDigest(s, nowMs, deps.policy);
  if (!decision.send) {
    if (decision.reason === 'invalid') deps.logger.warn('digest.settings_invalid', { orgId, field: 'schedule' });
    return { [decision.reason]: 1 };
  }
  const key = digestKey(decision.date);
  // A cheap look first: the content is gathered once a day, not on every pass of the day.
  if (await sentBefore(query, orgId, 'digest', key)) return { before: 1 };
  const content = await gatherDigest(query, { orgId, sections: s.sections, slotAtMs: decision.slotAtMs, nowMs, policy: deps.policy, minEvents: deps.minEvents });
  const payload = digestPayload({ date: decision.date, slotAt: decision.slotAtMs, timezone: s.timezone, sections: [...s.sections], ...content });
  return (await sendOnce(query, orgId, 'digest', key, payload)) === null ? { before: 1 } : { sent: 1 };
}

export function checkDigestPolicy(policy: DigestPolicy): void {
  if (!Number.isSafeInteger(policy.maxLateMs) || policy.maxLateMs < 0) throw new RangeError('the digest policy needs maxLateMs >= 0');
}

export interface DigestJobOptions extends WalkOptions {
  /** The open choices of the digest (lateness, sections by service type): INTERIM_DIGEST_POLICY until the owner answers. */
  readonly policy: DigestPolicy;
  /** The policy of the burn alerts: its minEvents decides the SLO warnings of the digest too. */
  readonly burnPolicy: BurnPolicy;
  /** The clock of the decisions; the database clock (SELECT now()) by default. */
  readonly clock?: (query: Query) => Promise<number>;
}

/** The daily digest of every company: start() after the database is up, stop() before it closes (see notifier/digest/README.md). */
export class DigestJob {
  readonly #walk: CompanyWalk;

  constructor(options: DigestJobOptions) {
    checkDigestPolicy(options.policy);
    checkBurnPolicy(options.burnPolicy);
    const clock = options.clock ?? databaseNow;
    const deps: DigestDeps = { policy: options.policy, minEvents: options.burnPolicy.minEvents, logger: options.logger };
    this.#walk = new CompanyWalk('digest', options, async (query, orgId) => digestCompany(query, orgId, await clock(query), deps));
  }

  start(): void {
    this.#walk.start();
  }

  stop(): Promise<void> {
    return this.#walk.stop();
  }

  tick(): Promise<WalkReport> {
    return this.#walk.tick();
  }
}

// The daily digest (T-328, BUSINESS_LOGIC 6: "Дайджест: ежедневно в заданное время"; G3: 09:00 Europe/Moscow). Every pass looks at the
// settings of each company (digest_settings, in its scope) and, when the slot of today's local date has come (settings.ts: DST-safe,
// after the moment it was switched on, not more than maxLateMs late), gathers the content and writes it once per company and local date
// (scheduled_sends kind digest, key YYYY-MM-DD) with its outbox row in the same transaction. Two workers, a restart or the next pass of the
// same day write nothing more. Recipients: the channels routed to the event `digest` (DATA_MODEL routes), resolved at send time (T-340).
// A company whose settings cannot be read gets no digest and is reported once per settings version (field name only).
// Three transactions when a digest is owed: (1) the settings and whether it was sent; (2) the SLO burn warnings, on their own, so that a
// database error there (a statement timeout over many results) cannot abort the digest: it then goes out without the SLO part and says
// so (`sloUnavailable`), and the failure is logged; (3) the rest of the content and the once-only send.
import type { Logger } from '../../logger.ts';
import { databaseNow, type Query } from '../../notifier/core/rows.ts';
import { OnceLog, versionOf } from '../../notifier/digest/once-log.ts';
import { digestKey, sendOnce, sentBefore } from '../../notifier/digest/once.ts';
import { type BurnPolicy, DIGEST_MAX_SLO_WARNINGS, type DigestPolicy } from '../../notifier/digest/params.ts';
import { digestPayload } from '../../notifier/digest/payload.ts';
import { CompanyWalk, type Counts, type InScope, type WalkOptions, type WalkReport } from '../../notifier/digest/walker.ts';
import { checkBurnPolicy, sloWarnings, type SloWarnings } from '../slo-burn/burn.ts';
import { gatherDigest } from './content.ts';
import { decideDigest, type DigestDecision, type DigestSettings, readDigestSettings } from './settings.ts';

export interface DigestDeps {
  readonly policy: DigestPolicy;
  /** The minimum sample of the SLO burn warnings in the digest (the same policy as the burn alerts). */
  readonly minEvents: number;
  readonly logger: Logger;
  readonly once: OnceLog;
  /** The clock of the decisions; the database clock by default. */
  readonly clock?: (query: Query) => Promise<number>;
}

type Owed = { readonly owed: false; readonly counts: Counts } | { readonly owed: true; readonly settings: DigestSettings; readonly decision: Extract<DigestDecision, { send: true }>; readonly nowMs: number };

/** Transaction 1: the settings, the decision and whether it was sent (the content is gathered once a day, not on every pass). */
async function owedDigest(query: Query, orgId: string, deps: DigestDeps): Promise<Owed> {
  const rows = await query('SELECT enabled, send_time, timezone, sections, enabled_at, updated_at FROM digest_settings WHERE org_id = $1', [orgId]);
  const read = readDigestSettings(rows[0]);
  if (read.state === 'off') return { owed: false, counts: { off: 1 } };
  const version = versionOf(rows[0]?.['updated_at']);
  if (read.state === 'invalid') {
    deps.once.warn('digest.settings_invalid', orgId, version, { orgId, field: read.field });
    return { owed: false, counts: { invalid: 1 } };
  }
  const nowMs = await (deps.clock ?? databaseNow)(query);
  const decision = decideDigest(read.settings, nowMs, deps.policy);
  if (!decision.send) {
    if (decision.reason === 'invalid') deps.once.warn('digest.settings_invalid', orgId, version, { orgId, field: 'schedule' });
    return { owed: false, counts: { [decision.reason]: 1 } };
  }
  if (await sentBefore(query, orgId, 'digest', digestKey(decision.date))) return { owed: false, counts: { before: 1 } };
  return { owed: true, settings: read.settings, decision, nowMs };
}

/** One company: writes its digest when it is owed and was not written. Counts: off, invalid, not_due, late, before, sent, slo_failed. */
export async function digestCompany(orgId: string, inScope: InScope, deps: DigestDeps): Promise<Counts> {
  const owed = await inScope((query) => owedDigest(query, orgId, deps));
  if (!owed.owed) return owed.counts;
  const { settings: s, decision, nowMs } = owed;
  let slo: SloWarnings | null;
  try {
    slo = await inScope((query) => sloWarnings(query, orgId, deps.minEvents, nowMs, DIGEST_MAX_SLO_WARNINGS, deps.once));
  } catch (error) {
    deps.logger.error('digest.slo_part_failed', error, { orgId });
    slo = null;
  }
  const sent = await inScope(async (query) => {
    const content = await gatherDigest(query, { orgId, sections: s.sections, slotAtMs: decision.slotAtMs, nowMs, policy: deps.policy });
    const payload = digestPayload({
      date: decision.date,
      slotAt: decision.slotAtMs,
      timezone: s.timezone,
      sections: [...s.sections],
      ...content,
      sloWarnings: slo?.warnings ?? [],
      moreSloWarnings: slo?.more ?? 0,
      sloSkipped: slo?.skipped ?? 0,
      sloUnavailable: slo === null,
    });
    return sendOnce(query, orgId, 'digest', digestKey(decision.date), payload);
  });
  return { ...(sent === null ? { before: 1 } : { sent: 1 }), ...(slo === null ? { slo_failed: 1 } : {}) };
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
    const deps: DigestDeps = {
      policy: options.policy,
      minEvents: options.burnPolicy.minEvents,
      logger: options.logger,
      once: new OnceLog(options.logger),
      ...(options.clock === undefined ? {} : { clock: options.clock }),
    };
    this.#walk = new CompanyWalk('digest', options, (orgId, inScope) => digestCompany(orgId, inScope, deps));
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

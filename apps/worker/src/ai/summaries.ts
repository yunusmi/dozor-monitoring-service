// The AI summary of open incidents (T-082, BUSINESS_LOGIC 11): what is happening, the probable cause, what to do, sources. Recomputed when
// the incident has an event newer than its summary, at most once a minute per incident. A sweep, like the escalation timer: no queue, no
// leader, a restarted worker finds every stale summary in the table.
//
// One pass: dozor_system lists the companies with open incidents (it may read only org_id, id, status of incidents); per company, in its
// own scope as dozor_app: the switch and the region (orgs.ai_enabled, orgs.region; no provider for the region or the switch off: skipped,
// nothing read), the open incidents with the instant of their newest event, and per stale one:
//   1. CLAIM in a short transaction: a compare-and-set of `summary_try_ms` in incidents.ai_summary on the database clock (merged into the
//      document; the draft's stamp stays). Several workers: only one claims an incident per minute; the others skip it. Then the data of
//      THIS incident (contracts incidents/ai facts.ts) is read in the same transaction, which ends before the model is asked.
//   2. ASK the model of the company's region with no transaction or connection held, under AI_TIMEOUT_MS.summary.
//   3. WRITE the summary (or `summary_error`) only where the stamp is still the one of step 1: a later claim (another worker after a
//      minute) wins, an older answer never overwrites a newer one.
// Grants: dozor_app may UPDATE incidents.ai_summary (migration 0002-03, PATCH columns); dozor_system only reads org_id, id, status.
// Nothing of a prompt or an answer is logged: the kind of a failure, the company and the incident only.
// Not audited: the summary is derived data the worker computes (like a notification), not a change by a person.
import {
  ask,
  AI_TIMEOUT_MS,
  type AiParams,
  type AiProvider,
  type AiProviders,
  type AiSettings,
  attemptOf,
  createProviders,
  type FetchLike,
  globalFetch,
  INTERIM_AI_PARAMS,
  readIncidentFacts,
  readSummaryAnswer,
  type StoredSummary,
  storedSummaryOf,
  type SummaryError,
  summaryPrompt,
} from '@dozor/contracts/incidents/ai';
import type { AppDatabase, SystemDatabase } from '@dozor/database/client';
import type { Logger } from '../logger.ts';

export interface AiSummaryOptions {
  readonly system: SystemDatabase<unknown>;
  readonly app: AppDatabase<unknown>;
  readonly logger: Logger;
  readonly providers: AiProviders;
  readonly params?: AiParams;
  readonly now?: () => number;
  /** Pause between two passes (default 15 s). */
  readonly tickMs?: number;
  /** Companies looked at in one pass at most (default 200); the next pass goes on after the last one. */
  readonly companiesPerTick?: number;
  /** Open incidents of one company looked at (newest first, default 50). */
  readonly incidentsPerCompany?: number;
  /** Models asked in one pass at most (default 10): the rest waits for the next pass. */
  readonly asksPerTick?: number;
  /**
   * Models asked for one company in one pass at most (default 3): a company with many stale incidents never takes the whole pass; the
   * next pass goes on after the last company served (round robin), so every company gets its turn.
   */
  readonly asksPerCompany?: number;
  readonly scopeTimeoutMs?: number;
}

export interface SummaryTickReport {
  readonly companies: number;
  readonly asked: number;
  readonly written: number;
  readonly failed: number;
  /** Claimed by another worker meanwhile, or the answer lost to a newer claim. */
  readonly skipped: number;
}

const COMPANIES = `SELECT DISTINCT org_id FROM incidents WHERE status <> 'resolved' AND org_id > $1::uuid ORDER BY org_id LIMIT $2`;
const FIRST_ORG = '00000000-0000-0000-0000-000000000000';
const OPEN = `SELECT i.id, i.ai_summary,
       (SELECT max(e.at) FROM incident_events e WHERE e.org_id = i.org_id AND e.incident_id = i.id) AS last_event_at
  FROM incidents i WHERE i.org_id = $1 AND i.status <> 'resolved' ORDER BY i.started_at DESC, i.id DESC LIMIT $2`;
const DOC = `(CASE WHEN jsonb_typeof(ai_summary) = 'object' THEN ai_summary ELSE '{}'::jsonb END)`;
const NOW_MS = 'floor(extract(epoch FROM now()) * 1000)';
/**
 * A stamp within one interval around now blocks. A little in the future too: now() is the START of a transaction, so a claim by another
 * worker whose transaction began later carries a stamp after this one's now(). A stamp of a wrong type, or further in the future (a
 * broken value), does not block.
 */
const RECENT = `coalesce(jsonb_typeof(ai_summary -> 'summary_try_ms') = 'number'
    AND (ai_summary ->> 'summary_try_ms')::numeric > ${NOW_MS} - $3 AND (ai_summary ->> 'summary_try_ms')::numeric <= ${NOW_MS} + $3, false)`;
const CLAIM = `UPDATE incidents SET ai_summary = ${DOC} || jsonb_build_object('summary_try_ms', ${NOW_MS})
  WHERE org_id = $1 AND id = $2 AND status <> 'resolved' AND NOT ${RECENT}
  RETURNING ai_summary ->> 'summary_try_ms' AS stamp`;
const WRITE = `UPDATE incidents SET ai_summary = (${DOC} - 'summary_error') || jsonb_build_object('summary', $3::jsonb)
  WHERE org_id = $1 AND id = $2 AND ai_summary ->> 'summary_try_ms' = $4 RETURNING id`;
const WRITE_ERROR = `UPDATE incidents SET ai_summary = ${DOC} || jsonb_build_object('summary_error', $3::text)
  WHERE org_id = $1 AND id = $2 AND ai_summary ->> 'summary_try_ms' = $4 RETURNING id`;

const instant = (v: unknown): number | null => {
  const t = v instanceof Date ? v.getTime() : typeof v === 'string' ? Date.parse(v) : Number.NaN;
  return Number.isFinite(t) ? t : null;
};

/** True when the summary is missing or older than the newest event, and the last attempt is at least `minIntervalMs` old (by `now`). */
export function isDue(stored: unknown, lastEventAt: unknown, now: number, minIntervalMs: number): boolean {
  const tried = attemptOf(stored, 'summary_try_ms');
  // as RECENT: up to one interval in the future still counts (another worker's clock), further is a broken value
  if (tried !== null && tried <= now + minIntervalMs && now - tried < minIntervalMs) return false;
  const summary = storedSummaryOf(stored);
  if (summary === null) return true;
  const newest = instant(lastEventAt);
  const seen = summary.events_at === null ? null : Date.parse(summary.events_at);
  return newest !== null && (seen === null || newest > seen);
}

type Claimed = { readonly kind: 'claimed'; readonly stamp: string; readonly input: Awaited<ReturnType<typeof readIncidentFacts>> } | { readonly kind: 'taken' };

export class AiSummaries {
  readonly #o: AiSummaryOptions;
  readonly #now: () => number;
  readonly #params: AiParams;
  #cursor = FIRST_ORG;
  #timer: NodeJS.Timeout | null = null;
  #running: Promise<void> | null = null;
  #active = false;
  #halted = false;

  constructor(options: AiSummaryOptions) {
    this.#o = options;
    this.#now = options.now ?? Date.now;
    this.#params = options.params ?? INTERIM_AI_PARAMS;
  }

  start(): void {
    if (this.#active) return;
    this.#active = true;
    this.#halted = false;
    if (this.#running === null) this.#schedule();
  }

  async stop(): Promise<void> {
    this.#active = false;
    this.#halted = true;
    if (this.#timer !== null) clearTimeout(this.#timer);
    this.#timer = null;
    await this.#running;
  }

  /**
   * One pass. The failure of one company or incident is logged and does not stop the others. Fair between companies: at most
   * asksPerCompany asks each, and the next pass starts after the last company this one looked at (when the ask budget ran out midway,
   * the companies after it come first next time); the end of the list starts over from the beginning.
   */
  async tick(): Promise<SummaryTickReport> {
    const timeoutMs = this.#o.scopeTimeoutMs ?? 10_000;
    const perTick = this.#o.companiesPerTick ?? 200;
    const asksPerTick = this.#o.asksPerTick ?? 10;
    const report = { companies: 0, asked: 0, written: 0, failed: 0, skipped: 0 };
    const after = this.#cursor;
    const orgs = await this.#o.system.system(async ({ query }) => query(COMPANIES, [after, perTick]), { timeoutMs });
    let served: string | null = null;
    let stopped = false;
    for (const org of orgs) {
      if (this.#halted || report.asked >= asksPerTick) {
        stopped = true;
        break;
      }
      const raw = org['org_id'];
      if (typeof raw !== 'string') continue;
      served = raw;
      report.companies += 1;
      try {
        await this.#company(raw, report, timeoutMs);
      } catch (error) {
        report.failed += 1;
        this.#o.logger.error('ai.summary_company_failed', error, { orgId: raw });
      }
    }
    // Stopped early or a full page: go on after the last company looked at. A short page walked to its end: start over.
    this.#cursor = (stopped || orgs.length >= perTick) && served !== null ? served : FIRST_ORG;
    return report;
  }

  async #company(orgId: string, report: { asked: number; written: number; failed: number; skipped: number }, timeoutMs: number): Promise<void> {
    const found = await this.#o.app.tenant(orgId, { timeoutMs }, async ({ query }) => {
      const [company] = await query('SELECT region, ai_enabled FROM orgs WHERE id = $1', [orgId]);
      // The switch must be exactly true; no row or no provider for the region: nothing is read or sent.
      if (company === undefined || company['ai_enabled'] !== true) return null;
      const provider = this.#o.providers.forRegion(typeof company['region'] === 'string' ? company['region'] : '');
      if (provider === null) return null;
      const now = this.#now();
      const open = await query(OPEN, [orgId, this.#o.incidentsPerCompany ?? 50]);
      const due = open.filter((row) => isDue(row['ai_summary'], row['last_event_at'], now, this.#params.minIntervalMs)).map((row) => String(row['id']));
      return { provider, due };
    });
    if (found === null) return;
    const before = report.asked;
    const perCompany = this.#o.asksPerCompany ?? 3;
    for (const incidentId of found.due) {
      if (this.#halted || report.asked >= (this.#o.asksPerTick ?? 10) || report.asked - before >= perCompany) return;
      try {
        await this.#incident(orgId, incidentId, found.provider, report, timeoutMs);
      } catch (error) {
        report.failed += 1;
        this.#o.logger.error('ai.summary_failed', error, { orgId, incidentId });
      }
    }
  }

  async #incident(orgId: string, incidentId: string, provider: AiProvider, report: { asked: number; written: number; failed: number; skipped: number }, timeoutMs: number): Promise<void> {
    const claimed = await this.#o.app.tenant(orgId, { timeoutMs }, async ({ query }): Promise<Claimed> => {
      const [row] = await query(CLAIM, [orgId, incidentId, this.#params.minIntervalMs]);
      const stamp = row?.['stamp'];
      if (typeof stamp !== 'string') return { kind: 'taken' };
      return { kind: 'claimed', stamp, input: await readIncidentFacts(query, orgId, incidentId, { similar: true, now: this.#now() }) };
    });
    if (claimed.kind === 'taken' || claimed.input === null) {
      report.skipped += 1;
      return;
    }
    const { facts, sources, eventsAt } = claimed.input;
    report.asked += 1;
    const answer = await ask(provider, summaryPrompt(facts, this.#params.language), AI_TIMEOUT_MS.summary);
    const newestDeploy = facts.deploys[0]?.version ?? null;
    const read = answer.kind === 'answer' ? readSummaryAnswer(answer.text, this.#params.language, newestDeploy) : null;
    let error: SummaryError | null = null;
    if (answer.kind === 'failed') error = answer.reason === 'timeout' ? 'timeout' : answer.reason === 'refused' ? 'refused' : 'provider';
    else if (read === null) error = 'invalid_answer';
    const written = await this.#o.app.tenant(orgId, { timeoutMs }, async ({ query }) => {
      if (error !== null || read === null || answer.kind !== 'answer') return query(WRITE_ERROR, [orgId, incidentId, error ?? 'provider', claimed.stamp]);
      const summary: StoredSummary = {
        happening: read.happening,
        cause: read.cause,
        actions: [...read.actions],
        sources: [...sources],
        provider: provider.name,
        model: answer.model,
        updated_at: new Date(this.#now()).toISOString(),
        events_at: eventsAt,
      };
      return query(WRITE, [orgId, incidentId, JSON.stringify(summary), claimed.stamp]);
    });
    if (error !== null) {
      report.failed += 1;
      // The kind only: never the prompt, the answer or a body of the provider.
      this.#o.logger.warn('ai.summary_not_built', { orgId, incidentId, provider: provider.name, reason: error, ...(answer.kind === 'failed' ? { failure: answer.reason } : {}) });
    } else if (written.length === 1) report.written += 1;
    else report.skipped += 1;
  }

  #schedule(): void {
    if (!this.#active || this.#timer !== null) return;
    this.#timer = setTimeout(() => {
      this.#timer = null;
      this.#running = this.tick().then(
        () => undefined,
        (error: unknown) => this.#o.logger.error('ai.summary_tick_failed', error),
      );
      void this.#running.finally(() => {
        this.#running = null;
        this.#schedule();
      });
    }, this.#o.tickMs ?? 15_000);
  }
}

export interface StartAiSummaries {
  readonly system: SystemDatabase<unknown>;
  readonly app: AppDatabase<unknown>;
  readonly logger: Logger;
  /** The providers of the process, read by config.ts (aiSettingsFromEnv: ANTHROPIC_API_KEY, YANDEX_GPT_API_KEY, ... AI_ENV). */
  readonly settings: AiSettings;
  readonly fetch?: FetchLike;
  readonly now?: () => number;
  readonly tickMs?: number;
}

/**
 * The one entry point for worker.ts: starts the sweep when at least one region has a provider, else null (AI off everywhere, nothing
 * runs). Variables set wrong are named once (never a value). Stop it with `stop()` at shutdown.
 */
export function startAiSummaries(deps: StartAiSummaries): AiSummaries | null {
  const settings = deps.settings;
  if (settings.problems.length > 0) deps.logger.warn('ai.settings_ignored', { variables: [...settings.problems] });
  if (settings.ru === null && settings.eu === null) return null;
  const summaries = new AiSummaries({
    system: deps.system,
    app: deps.app,
    logger: deps.logger,
    providers: createProviders(settings, deps.fetch ?? globalFetch),
    ...(deps.now === undefined ? {} : { now: deps.now }),
    ...(deps.tickMs === undefined ? {} : { tickMs: deps.tickMs }),
  });
  summaries.start();
  return summaries;
}

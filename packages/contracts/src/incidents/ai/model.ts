// The AI document of an incident (T-082, BUSINESS_LOGIC 11): what `incidents.ai_summary` stores and what the API shows of it.
//
// STORED (the column, written only by the worker and the draft route of the API, always merged key by key, never replaced whole):
//   { summary?: StoredSummary, summary_try_ms?: number, summary_error?: string, draft_try_ms?: number }
//   `*_try_ms` are database instants in epoch milliseconds of the last attempt: the per-incident rate limit (one per minute) is a
//   compare-and-set on them in SQL, so every worker and API process agrees. A key of a wrong type counts as missing.
// SHOWN (`Incident.ai_summary` of the API, a JsonPayload in the contract, so no endpoint changes):
//   { state: 'ready', happening, cause, actions, sources (labels), source_refs, updated_at }   the latest summary
//   { state: 'pending' }                                    AI is on for the company, the incident is open, none yet
//   { state: 'failed' }                                     AI is on, the last attempt failed and there is no summary yet
//   { state: 'unavailable', reason: 'company_off' | 'not_configured' }   AI is off: the clients hide their AI controls
//   null                                                    nothing to show (a resolved incident without a summary, or a route that
//                                                           did not read the company's switch: see `summaryView`)
import { z } from 'zod';

/**
 * Interim values (Q-13 answered the provider; these are not product answers). `language`: the summary and the draft are written in Russian
 * (UI language, CLAUDE.md "Russian first"); there is no per-company language. `minIntervalMs`: BUSINESS_LOGIC 11 "not more often than once
 * a minute", for the summary and for the draft. Bounds of what is sent: see `LIMITS`.
 */
export type AiLanguage = 'ru' | 'en';
export interface AiParams {
  readonly language: AiLanguage;
  readonly minIntervalMs: number;
}
export const INTERIM_AI_PARAMS: AiParams = Object.freeze({ language: 'ru', minIntervalMs: 60_000 });

/** Hard bounds of one prompt and one answer. */
export const LIMITS = Object.freeze({
  /** Characters of the data block of one prompt (JSON); the oldest events are dropped first to fit. */
  inputChars: 24_000,
  /** Events read and sent at most (the newest ones; the summary needs the recent course, the draft the whole timeline up to this). */
  events: 150,
  alerts: 20,
  failures: 5,
  deploys: 5,
  similar: 3,
  /** Code points of one free text (note, error, message). */
  text: 600,
  title: 300,
  /** Characters of a model answer that are read at all. */
  answerChars: 60_000,
  summaryField: 1_200,
  action: 300,
  actions: 5,
  section: 6_000,
  tasks: 10,
  task: 300,
});

export const AI_PROVIDER_NAMES = ['yandex', 'claude', 'fake'] as const;
export type AiProviderName = (typeof AI_PROVIDER_NAMES)[number];

export const AI_SOURCE_KINDS = ['check', 'deploy', 'incident'] as const;
export const AiSource = z.object({
  kind: z.enum(AI_SOURCE_KINDS),
  id: z.uuid(),
  /** Language-neutral: a service name with the check kind, a version, "INC-12". */
  label: z.string().min(1).max(200),
});
export type AiSource = z.infer<typeof AiSource>;

export const StoredSummary = z.object({
  happening: z.string().min(1).max(LIMITS.summaryField),
  cause: z.string().min(1).max(LIMITS.summaryField).nullable(),
  actions: z.array(z.string().min(1).max(LIMITS.action)).max(LIMITS.actions),
  sources: z.array(AiSource).max(LIMITS.deploys + LIMITS.similar + 1),
  provider: z.enum(AI_PROVIDER_NAMES),
  model: z.string().min(1).max(100),
  updated_at: z.iso.datetime({ offset: true }),
  /** The newest event the summary has seen (ISO, null: none): a newer event makes it stale. */
  events_at: z.iso.datetime({ offset: true }).nullable(),
});
export type StoredSummary = z.infer<typeof StoredSummary>;

export const SUMMARY_ERRORS = ['timeout', 'provider', 'refused', 'invalid_answer'] as const;
export type SummaryError = (typeof SUMMARY_ERRORS)[number];

/** What the switch of the company and the configuration of its region say. `unknown`: the caller did not read them. */
export type AiAvailability = 'on' | 'company_off' | 'not_configured' | 'unknown';

export type AiSummaryView =
  | {
      readonly state: 'ready';
      readonly happening: string;
      readonly cause: string | null;
      readonly actions: readonly string[];
      readonly sources: readonly string[];
      readonly source_refs: readonly AiSource[];
      readonly updated_at: string;
    }
  | { readonly state: 'pending' }
  | { readonly state: 'failed' }
  | { readonly state: 'unavailable'; readonly reason: 'company_off' | 'not_configured' };

function isRecord(v: unknown): v is Record<string, unknown> {
  return typeof v === 'object' && v !== null && !Array.isArray(v);
}

/** The stored summary, or null when there is none or it does not match (an unreadable one is "none", never an error). */
export function storedSummaryOf(stored: unknown): StoredSummary | null {
  if (!isRecord(stored)) return null;
  const parsed = StoredSummary.safeParse(stored['summary']);
  return parsed.success ? parsed.data : null;
}

/** A finite number under `key` (epoch ms of an attempt), else null. */
export function attemptOf(stored: unknown, key: 'summary_try_ms' | 'draft_try_ms'): number | null {
  if (!isRecord(stored)) return null;
  const v = stored[key];
  return typeof v === 'number' && Number.isFinite(v) ? v : null;
}

/**
 * `Incident.ai_summary` of the API. With `availability` 'unknown' (a route that did not read the switch of the company) only a stored
 * summary is shown, else null: such a route never claims "pending" for a company that turned AI off.
 */
export function summaryView(stored: unknown, status: string, availability: AiAvailability): AiSummaryView | null {
  if (availability === 'company_off' || availability === 'not_configured') return { state: 'unavailable', reason: availability };
  const summary = storedSummaryOf(stored);
  if (summary !== null) {
    return {
      state: 'ready',
      happening: summary.happening,
      cause: summary.cause,
      actions: summary.actions,
      sources: summary.sources.map((s) => s.label),
      source_refs: summary.sources,
      updated_at: summary.updated_at,
    };
  }
  if (availability === 'unknown' || status === 'resolved') return null;
  const error = isRecord(stored) ? stored['summary_error'] : undefined;
  return typeof error === 'string' && (SUMMARY_ERRORS as readonly string[]).includes(error) ? { state: 'failed' } : { state: 'pending' };
}

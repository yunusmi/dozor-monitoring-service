// The AI postmortem draft (T-235, done with T-082): `POST /incidents/{id}/postmortem/draft` -> Postmortem. A SUGGESTION, never stored:
// the answer is a Postmortem with status `draft` (the id of the stored postmortem when there is one, else a new id that nothing stores),
// the person puts it into the editor and saves it with PUT (web postmortem/source.ts, assumption 2). Stored text is never overwritten.
// The call to the model runs outside the transaction of the request (app/probe-steps.ts): step 1 checks rights, the company switch and
// the region, stamps the attempt (rate limit) and writes the audit entry; step 2 asks the model with no connection held; step 3 answers
// (the pipeline reads the caller's rights again first) and audits the outcome by sizes only.
import { ask, AI_TIMEOUT_MS, type AiProvider, INTERIM_AI_PARAMS, postmortemPrompt, readIncidentFacts, readPostmortemAnswer, type PostmortemAnswer } from '@dozor/contracts/incidents/ai';
import { ApiError, type ProbeCaps } from '../../app/index.ts';
import type { Query } from './escalate.ts';

/** Drafts at once: per process, per company, per caller; the whole call (the provider's own time-out is AI_TIMEOUT_MS.draft, shorter). */
export const DRAFT_CAPS: ProbeCaps = Object.freeze({ name: 'incidents.postmortem.draft', perProcess: 8, perCompany: 2, perCaller: 1, timeoutMs: 50_000 });

/**
 * The rate limit (BUSINESS_LOGIC 11, one per minute per incident): a compare-and-set of `draft_try_ms` in the AI document on the
 * database clock, under the incident row lock the request already holds. True when this request may ask; the stamp is merged into the
 * document (the summary's keys stay). A stamp up to one interval in the future blocks too (now() is the start of a transaction: a
 * request whose transaction began later stamps after this one's now()); a stamp of a wrong type, or further in the future, does not.
 */
export async function stampDraft(query: Query, orgId: string, incidentId: string, minIntervalMs: number): Promise<boolean> {
  const rows = await query(
    `UPDATE incidents
        SET ai_summary = (CASE WHEN jsonb_typeof(ai_summary) = 'object' THEN ai_summary ELSE '{}'::jsonb END)
                         || jsonb_build_object('draft_try_ms', floor(extract(epoch FROM now()) * 1000))
      WHERE org_id = $1 AND id = $2
        AND NOT coalesce(jsonb_typeof(ai_summary -> 'draft_try_ms') = 'number'
                         AND (ai_summary ->> 'draft_try_ms')::numeric > floor(extract(epoch FROM now()) * 1000) - $3
                         AND (ai_summary ->> 'draft_try_ms')::numeric <= floor(extract(epoch FROM now()) * 1000) + $3, false)
      RETURNING id`,
    [orgId, incidentId, minIntervalMs],
  );
  return rows.length === 1;
}

export const draftTooSoon = (minIntervalMs: number): ApiError =>
  new ApiError('rate_limited', 'an AI draft of this incident was asked less than a minute ago', { headers: { 'retry-after': String(Math.ceil(minIntervalMs / 1000)) } });

/**
 * AI off for the company or its region: 409 `ai_unavailable` (a lasting state, not a transient failure: that one is 503 `unavailable`).
 * The web's postmortem screen shows "AI is not available" for it; the message names the reason.
 */
export const aiUnavailable = (reason: 'company_off' | 'not_configured'): ApiError =>
  new ApiError('ai_unavailable', reason === 'company_off' ? 'AI is turned off in the settings of the company' : 'AI is not set up for the region of the company');

export interface DraftInput {
  readonly prompt: ReturnType<typeof postmortemPrompt>;
}

/** Step 1 reads what the model will see: only this incident (facts.ts), in the transaction of the request. */
export async function draftInput(query: Query, orgId: string, incidentId: string, now: number): Promise<DraftInput | null> {
  const bundle = await readIncidentFacts(query, orgId, incidentId, { similar: false, now });
  return bundle === null ? null : { prompt: postmortemPrompt(bundle.facts, INTERIM_AI_PARAMS.language) };
}

export type DraftOutcome = { readonly kind: 'draft'; readonly draft: PostmortemAnswer } | { readonly kind: 'failed'; readonly reason: string };

/** Step 2: the model, with no transaction (the probe of probe-steps). Never throws for a failure of the provider or a bad answer. */
export async function runDraft(provider: AiProvider, input: DraftInput, signal: AbortSignal): Promise<DraftOutcome> {
  const answer = await ask(provider, input.prompt, AI_TIMEOUT_MS.draft, signal);
  if (answer.kind === 'failed') return { kind: 'failed', reason: answer.reason };
  const draft = readPostmortemAnswer(answer.text);
  return draft === null ? { kind: 'failed', reason: 'invalid_answer' } : { kind: 'draft', draft };
}

/** The contract Postmortem of a draft (empty sections left out, as the PUT body of the web leaves them out). */
export function draftView(id: string, incidentId: string, draft: PostmortemAnswer, now: Date): Record<string, unknown> {
  const body: Record<string, string> = {};
  for (const key of ['summary', 'impact', 'root_cause', 'resolution', 'lessons'] as const) if (draft[key] !== '') body[key] = draft[key];
  return { id, incident_id: incidentId, status: 'draft', body, tasks: draft.tasks.map((title) => ({ title, owner_id: null, done: false })), updated_at: now.toISOString() };
}

/** The audit of a draft: sizes only, never the text (as notes and postmortems). */
export function draftAudit(draft: PostmortemAnswer): Record<string, unknown> {
  return {
    ai_postmortem_draft: 'built',
    section_lengths: { summary: draft.summary.length, impact: draft.impact.length, root_cause: draft.root_cause.length, resolution: draft.resolution.length, lessons: draft.lessons.length },
    tasks: draft.tasks.length,
  };
}

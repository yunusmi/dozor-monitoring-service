// AI of an incident (T-082 summary, T-235 postmortem draft; Q-13): `@dozor/contracts/incidents/ai`. Shared by the API (the draft and the
// view of `Incident.ai_summary`) and the worker (the summary). Not an endpoint domain: the routes are in ../index.ts.
//   model.ts      the stored document, its view, the interim parameters and limits
//   scrub.ts      what free text may leave (no e-mails, phones, credentials, keys)
//   facts.ts      the data of one incident a model may see (read with the caller's query function)
//   prompt.ts     the prompts (untrusted data fenced) and the reading of the answers
//   providers.ts  YandexGPT (ru), Claude (eu), fake; settings from the environment
import { type AiFailure, type AiProvider, AiProviderError } from './providers.ts';
import type { Prompt } from './prompt.ts';

export * from './model.ts';
export * from './scrub.ts';
export * from './facts.ts';
export * from './prompt.ts';
export * from './providers.ts';

/** How long one call to a provider may take. */
export const AI_TIMEOUT_MS = Object.freeze({ summary: 30_000, draft: 45_000 });

export type AskOutcome = { readonly kind: 'answer'; readonly text: string; readonly model: string } | { readonly kind: 'failed'; readonly reason: AiFailure };

/**
 * One call under a time-out (and the caller's signal, when given). Every failure is an outcome with its kind, never a throw: the caller
 * decides what to store or answer. Nothing is logged here; the caller logs the kind only (never the prompt or the answer).
 */
export async function ask(provider: AiProvider, prompt: Prompt, timeoutMs: number, signal?: AbortSignal): Promise<AskOutcome> {
  const timeout = AbortSignal.timeout(timeoutMs);
  const combined = signal === undefined ? timeout : AbortSignal.any([signal, timeout]);
  try {
    const answer = await provider.complete({ system: prompt.system, user: prompt.user, maxTokens: prompt.maxTokens, signal: combined });
    return { kind: 'answer', text: answer.text, model: answer.model };
  } catch (error) {
    if (error instanceof AiProviderError) return { kind: 'failed', reason: error.kind };
    if (combined.aborted) return { kind: 'failed', reason: 'timeout' };
    throw error;
  }
}

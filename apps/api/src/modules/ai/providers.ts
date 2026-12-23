// The AI providers of this API process (T-082, Q-13) and what the switch of a company and the configuration of its region say.
import type { AiAvailability, AiProvider, AiProviders } from '@dozor/contracts/incidents/ai';

/** The injection token of the AiProviders of the process (module.ts; global). Missing (a test app without the module): AI is off. */
export const AI_PROVIDERS = Symbol('dozor.ai.providers');

type Query = (sql: string, values?: readonly unknown[]) => Promise<Record<string, unknown>[]>;

export type AiState = { readonly availability: 'on'; readonly provider: AiProvider } | { readonly availability: Exclude<AiAvailability, 'on' | 'unknown'>; readonly provider: null };

/**
 * Reads the region and `ai_enabled` of the company in the transaction of the request (RLS: its own row only). The company switch wins
 * over the configuration: `company_off` whenever it is off; `not_configured` when the region of the company has no provider.
 */
export async function aiState(query: Query, orgId: string, providers: AiProviders | null): Promise<AiState> {
  const row = (await query('SELECT region, ai_enabled FROM orgs WHERE id = $1', [orgId]))[0];
  // No row (a company being removed) or a switch that is not exactly true: off. Fail closed.
  if (row === undefined || row['ai_enabled'] !== true) return { availability: 'company_off', provider: null };
  const provider = providers?.forRegion(typeof row['region'] === 'string' ? row['region'] : '') ?? null;
  return provider === null ? { availability: 'not_configured', provider: null } : { availability: 'on', provider };
}

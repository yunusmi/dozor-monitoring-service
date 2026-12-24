// EVERY name, path and protocol detail that the web panel assumes and that no document or contract fixes yet. All of them are
// PARAMETERS of the code that uses them (nothing below is imported by the logic), listed here in one place; reference: Q-46.
// When the backend decides, change this file only, and strike the entry.
//
//  1. DECIDED (Q-46, T-374): the companies of the user come from `GET /me/orgs` (contract `me.orgs.list`), answer
//     `{items: [{id, name, slug, timezone, role, env_scope, environments: [{id, key, name}]}]}` (`env_scope: null` = every environment;
//     anything else, or missing, = limited).
//  2. "Who is on call now": no endpoint exists; the panel shows "not known" and never invents a person.
//  3. DECIDED (Q-46, T-374): CSRF is checked by the API from `Sec-Fetch-Site` / `Origin`, which the browser sets on a same-origin fetch
//     (strategy `fetch-metadata`, api/csrf.ts). No cookie, no header of the client; the API must be called on the page's own origin.
//  4. DECIDED (Q-46, T-374): the web client is the cookie session (no `X-Dozor-Client` header; the mobile apps send one and get tokens),
//     and on company paths without `{org}` the company is named by `X-Dozor-Org` (the id of the company of the screen, never on an
//     account route; api/client.ts companyHeaders, forCompany).
//  5. WebSocket: the URL `/ws` of the same origin (API.md has `wss://app.dozor.run/ws`), the subscribe message of the contract, and the
//     close codes 1008/4401/4403 as "refused": none of the codes is in the contracts. A refusal makes the client re-probe the session,
//     it never signs out by itself.
//  6. Regional hosts: the API base is a parameter (`apiBase`); a region-to-host map comes from the contracts (T-024, Q-10), not from here.
//     A host other than the page's own would also need another CSRF strategy (3).
import type { CsrfStrategy } from './api/csrf';

export interface ApiAssumptions {
  readonly apiBase: string;
  readonly companiesPath: string;
  readonly csrf: CsrfStrategy;
  readonly wsPath: string;
}

export const API_ASSUMPTIONS: ApiAssumptions = {
  apiBase: '/api/v1',
  companiesPath: '/me/orgs',
  csrf: { strategy: 'fetch-metadata' },
  wsPath: '/ws',
};

/** Open product question (profile or company zone): an explicit parameter, here as the chosen value. */
export const TIME_ZONE_POLICY = 'profile-first' as const;

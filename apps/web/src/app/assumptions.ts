// EVERY name, path and protocol detail that the web panel assumes and that no document or contract fixes yet. All of them are
// PARAMETERS of the code that uses them (nothing below is imported by the logic), listed here in one place; reference: Q-46.
// When the backend decides, change this file only, and strike the entry.
//
//  1. companiesPath: the call that lists the user's companies with role, env_scope and environments. API.md has `GET /me` and
//     `GET /orgs/{org}`, no list. Assumed answer: `{items: [{id, name, slug, timezone, role, env_scope, environments: [{id, key, name}]}]}`
//     (`env_scope: null` = every environment; anything else, or missing, = limited).
//  2. "Who is on call now": no endpoint exists; the panel shows "not known" and never invents a person.
//  3. CSRF: strategy, cookie name and header name are not fixed. double-submit is assumed. A readable cookie without the `__Host-`
//     prefix can be overwritten from a sibling subdomain; if the server uses double-submit it should use a `__Host-` name (and then
//     this one changes). The client FAILS CLOSED without the cookie, so a first-time visitor can only sign in if the server sets the
//     cookie on an earlier anonymous GET (backend requirement, not stated anywhere yet).
//  4. How a company is chosen on paths without `{org}` and how the web client says "cookie, not tokens" (Q-46 itself): the panel
//     sends no org header today.
//  5. WebSocket: the URL `/ws` of the same origin (API.md has `wss://dozor.dev/ws`), the subscribe message of the contract, and the
//     close codes 1008/4401/4403 as "refused": none of the codes is in the contracts. A refusal makes the client re-probe the session,
//     it never signs out by itself.
//  6. Regional hosts: the API base is a parameter (`apiBase`); a region-to-host map comes from the contracts (T-024, Q-10), not from here.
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
  csrf: { strategy: 'double-submit', cookieName: 'dozor_csrf', headerName: 'X-CSRF-Token' },
  wsPath: '/ws',
};

/** Open product question (profile or company zone): an explicit parameter, here as the chosen value. */
export const TIME_ZONE_POLICY = 'profile-first' as const;

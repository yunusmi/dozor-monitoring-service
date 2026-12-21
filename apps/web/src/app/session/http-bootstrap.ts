import type { ApiClient } from '../api/client';
import { parseMeResponse } from '../api/contracts';
import { ApiError } from '../api/errors';
import type { SessionBootstrap, SessionCompany, SessionEnvironment, SessionUser } from './types';

export interface HttpBootstrapOptions {
  client: ApiClient;
  /**
   * Path that lists the companies of the user with their role and environments: `/me/orgs` (contract `me.orgs.list` of
   * @dozor/contracts/me, T-374). The answer is
   * `{items: [{id, name, slug, timezone, role, env_scope, environments: [{id, key, name}]}], truncated}` (`truncated`: the person is in
   * more than MAX_ME_ORGS companies; the panel shows the first ones and does not read the flag yet); parseCompanies reads it (session.test.ts checks it against the contract). The caller names the path (assumptions.ts).
   */
  companiesPath: string;
}

function invalid(what: string): ApiError {
  return new ApiError({ code: 'invalid_response', status: 200, message: `unexpected shape of ${what}` });
}

function isRecord(v: unknown): v is Record<string, unknown> {
  return typeof v === 'object' && v !== null && !Array.isArray(v);
}

function str(v: unknown): string | null {
  return typeof v === 'string' && v !== '' ? v : null;
}

export function parseUser(raw: unknown): SessionUser {
  const me = parseMeResponse(raw);
  if (me === null) throw invalid('/me');
  return { id: me.id, email: me.email, name: me.name, locale: me.locale, timezone: me.timezone };
}

function parseEnvironment(raw: unknown): SessionEnvironment {
  if (!isRecord(raw)) throw invalid('environment');
  const id = str(raw['id']);
  const key = str(raw['key']);
  const name = str(raw['name']);
  if (id === null || key === null || name === null) throw invalid('environment');
  return { id, key, name };
}

export function parseCompanies(raw: unknown): SessionCompany[] {
  if (!isRecord(raw) || !Array.isArray(raw['items'])) throw invalid('companies');
  return raw['items'].map((item: unknown): SessionCompany => {
    if (!isRecord(item) || !Array.isArray(item['environments'])) throw invalid('company');
    const id = str(item['id']);
    const name = str(item['name']);
    const slug = str(item['slug']);
    const timezone = str(item['timezone']);
    const role = str(item['role']);
    if (id === null || name === null || slug === null || timezone === null || role === null) throw invalid('company');
    // `env_scope: null` is the only spelling of "every environment"; anything else, also a missing key, is a limited scope.
    const unrestrictedScope = 'env_scope' in item && item['env_scope'] === null;
    return { id, name, slug, timezone, role, unrestrictedScope, environments: item['environments'].map(parseEnvironment) };
  });
}

export function createHttpBootstrap(options: HttpBootstrapOptions): SessionBootstrap {
  const { client, companiesPath } = options;
  return {
    async load(signal) {
      // The session probe: its 401 is the answer "not signed in", not a lost session, so it does not fire the global handler.
      const user = await client.request({ path: '/me', signal, parse: parseUser, skipUnauthenticatedHandler: true });
      const companies = await client.request({ path: companiesPath, signal, parse: parseCompanies });
      return { user, companies };
    },
    // No "who is on call now" endpoint exists yet: honest "unknown" instead of an invented call. The shell shows "nobody is known".
    loadOnCall() {
      return Promise.resolve(null);
    },
  };
}

import type { ApiClient } from '../api/client';
import { parseMeResponse } from '../api/contracts';
import { ApiError } from '../api/errors';
import type { SessionBootstrap, SessionCompany, SessionEnvironment, SessionUser } from './types';

export interface HttpBootstrapOptions {
  client: ApiClient;
  /**
   * Path that lists the companies of the user with their role and environments. OPEN QUESTION for the API: the documented API has
   * `GET /me` and `GET /orgs/{org}` but no list of the user's companies and no "who is on call now" call. No default is invented:
   * the caller names the path; the expected answer is `{items: [{id, name, slug, timezone, role, environments: [{id, key, name}]}]}`.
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
  if (!isRecord(raw)) throw invalid('/me');
  const id = str(raw['id']);
  const email = str(raw['email']);
  const locale = str(raw['locale']);
  const timezone = str(raw['timezone']);
  const name = raw['name'] === null ? null : str(raw['name']);
  if (id === null || email === null || locale === null || timezone === null || (name === null && raw['name'] !== null)) throw invalid('/me');
  return { id, email, name, locale, timezone };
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
      const user = await client.request({ path: '/me', signal, parse: (raw) => parseUser(parseMeResponse(raw)), skipUnauthenticatedHandler: true });
      const companies = await client.request({ path: companiesPath, signal, parse: parseCompanies });
      return { user, companies };
    },
    // No endpoint for it exists yet: honest "unknown" instead of an invented call. The shell shows "nobody is known".
    loadOnCall() {
      return Promise.resolve(null);
    },
  };
}

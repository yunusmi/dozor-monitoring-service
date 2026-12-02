import { validateHttpPath } from '@dozor/core/checks';
import { type BaseUrlOptions, joinEndpointUrl } from '@dozor/core/config';
import { RefusedError } from './errors.ts';
import { type Host, parseHost } from './host.ts';
import type { RefusalReason } from './types.ts';

const MAX_URL = 8192;
// the key a form shows: the path is too long once it is encoded, although every character is allowed
const TOO_LONG = { issue: 'checks.config.url_too_long', max: MAX_URL } as const;

export interface Target {
  readonly url: URL;
  readonly host: Host;
  readonly port: number;
  readonly secure: boolean;
}

// The same gate for the configured address and for every redirect.
export function targetOf(url: URL): Target {
  if (url.protocol !== 'http:' && url.protocol !== 'https:') throw new RefusedError('scheme_forbidden');
  if (url.username !== '' || url.password !== '') throw new RefusedError('credentials_in_url');
  if (url.href.length > MAX_URL) throw new RefusedError('url_invalid', TOO_LONG);
  const host = parseHost(url.hostname);
  if (host === null) throw new RefusedError('host_invalid');
  const secure = url.protocol === 'https:';
  return { url, host, port: url.port === '' ? (secure ? 443 : 80) : Number(url.port), secure };
}

function parseUrl(text: string, base?: URL): URL {
  if (typeof text !== 'string' || text.length === 0) throw new RefusedError('url_invalid');
  if (text.length > MAX_URL) throw new RefusedError('url_invalid', TOO_LONG);
  if (!URL.canParse(text, base?.href)) throw new RefusedError('url_invalid');
  return new URL(text, base);
}

export type UrlRules = Omit<BaseUrlOptions, 'onboarding'>;

// full URL = service_envs.base_url + path (DATA_MODEL); the form of both is decided by @dozor/core.
export function joinIssue(baseUrl: string, path: string, rules: UrlRules): { readonly code: string } | { readonly url: string } {
  if (typeof baseUrl !== 'string' || typeof path !== 'string') return { code: 'base_url_invalid' };
  const pathCheck = validateHttpPath(path);
  if (!pathCheck.ok) return { code: pathCheck.issues[0]?.key ?? 'endpoint_path_invalid' };
  const joined = joinEndpointUrl(baseUrl, path, { ...rules, onboarding: false });
  return joined.ok ? { url: joined.url } : { code: joined.error };
}

const REASONS: ReadonlyMap<string, RefusalReason> = new Map<string, RefusalReason>([
  ['base_url_scheme_unsupported', 'scheme_forbidden'],
  ['base_url_https_required', 'scheme_forbidden'],
  ['base_url_has_credentials', 'credentials_in_url'],
  ['base_url_ip_literal', 'host_invalid'],
]);

// The run itself decides what may be saved: there is one set of limits, not two that drift apart.
export function urlIssue(baseUrl: string, path: string, rules: UrlRules): string | null {
  try {
    checkTarget(baseUrl, path, rules);
    return null;
  } catch (error) {
    if (!(error instanceof RefusedError)) throw error;
    const issue = error.params.issue;
    // a key of the form, not of a run (checks.net.*)
    return typeof issue === 'string' ? issue : `checks.config.${error.reason}`;
  }
}

export function checkTarget(baseUrl: string, path: string, rules: UrlRules): Target {
  const joined = joinIssue(baseUrl, path, rules);
  if ('code' in joined) throw new RefusedError(REASONS.get(joined.code) ?? 'url_invalid', { issue: joined.code });
  const base = targetOf(parseUrl(baseUrl.trim()));
  const target = targetOf(parseUrl(joined.url));
  // the path must change neither the origin nor leave the base path, also after the parser has resolved dot segments
  const root = `${base.url.pathname.replace(/\/+$/, '')}/`;
  if (target.url.origin !== base.url.origin || !target.url.pathname.startsWith(root)) throw new RefusedError('url_invalid');
  return target;
}

export function redirectTarget(from: Target, location: string, allowDowngrade: boolean): Target {
  const target = targetOf(parseUrl(location, from.url));
  if (from.secure && !target.secure && !allowDowngrade) throw new RefusedError('redirect_downgrade');
  return target;
}

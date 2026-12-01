import { validateHttpPath } from '@dozor/core/checks';
import { RefusedError } from './errors.ts';
import { type Host, parseHost } from './host.ts';

const MAX_URL = 8192;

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
  if (url.href.length > MAX_URL) throw new RefusedError('url_invalid');
  const host = parseHost(url.hostname);
  if (host === null) throw new RefusedError('host_invalid');
  const secure = url.protocol === 'https:';
  return { url, host, port: url.port === '' ? (secure ? 443 : 80) : Number(url.port), secure };
}

function parseUrl(text: string, base?: URL): URL {
  if (typeof text !== 'string' || text.length === 0 || text.length > MAX_URL) throw new RefusedError('url_invalid');
  if (!URL.canParse(text, base?.href)) throw new RefusedError('url_invalid');
  return new URL(text, base);
}

// full URL = service_envs.base_url + path (DATA_MODEL)
export function checkTarget(baseUrl: string, path: string): Target {
  const pathCheck = validateHttpPath(path);
  if (!pathCheck.ok) throw new RefusedError('url_invalid', { issue: pathCheck.issues[0]?.key ?? null });
  const base = parseUrl(baseUrl);
  const target = targetOf(base);
  if (/[?#\s\\\p{Cc}]/u.test(baseUrl)) throw new RefusedError('url_invalid');
  const url = parseUrl(`${base.origin}${base.pathname.replace(/\/+$/, '')}${path}`);
  // the path must not change where the request goes
  if (url.origin !== base.origin) throw new RefusedError('url_invalid');
  return { ...target, url };
}

export function redirectTarget(from: Target, location: string, allowDowngrade: boolean): Target {
  const target = targetOf(parseUrl(location, from.url));
  if (from.secure && !target.secure && !allowDowngrade) throw new RefusedError('redirect_downgrade');
  return target;
}

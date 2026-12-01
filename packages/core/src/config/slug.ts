// Company slug: Latin letters, digits and single hyphens. Used in addresses, so it follows DNS label rules.

import { dropZeroWidth } from './text.ts';

export const SLUG_MIN_LENGTH = 3;
export const SLUG_MAX_LENGTH = 40;

/**
 * Default reserved names: Dozor's own hosts (api, ws, hb, agent, status, ...), the first segments of the public API
 * (API.md) and common service names. Pass another list to `validateSlug` to change it; this one is frozen.
 */
export const DEFAULT_RESERVED_SLUGS: readonly string[] = Object.freeze([
  // hosts and endpoints
  'admin', 'agent', 'agents', 'api', 'app', 'assets', 'auth', 'billing', 'blog', 'cdn', 'dashboard', 'docs', 'dozor',
  'ftp', 'hb', 'heartbeat', 'help', 'internal', 'login', 'logout', 'mail', 'oauth', 'root', 'signup', 'smtp',
  'static', 'status', 'support', 'system', 'web', 'ws', 'www',
  // pages of the panel and the site next to the company address
  'account', 'onboarding', 'register', 'settings', 'sign-in', 'sign-out', 'sign-up', 'signin', 'signout',
  // first segments of the API (API.md); slug.test.ts compares them with the list of endpoints
  'alert-rules', 'analytics', 'channels', 'checks', 'deploys', 'digest', 'environments', 'escalation-policies', 'imports',
  'incidents', 'invites', 'maintenance', 'me', 'orgs', 'public', 'routes', 'schedules', 'secrets', 'services', 'slos',
  'status-pages', 'swap-requests', 'templates',
]);

const TRANSLIT: Readonly<Record<string, string>> = {
  'а': 'a', 'б': 'b', 'в': 'v', 'г': 'g', 'д': 'd', 'е': 'e', 'ё': 'e', 'ж': 'zh', 'з': 'z', 'и': 'i', 'й': 'y', 'к': 'k', 'л': 'l', 'м': 'm',
  'н': 'n', 'о': 'o', 'п': 'p', 'р': 'r', 'с': 's', 'т': 't', 'у': 'u', 'ф': 'f', 'х': 'kh', 'ц': 'ts', 'ч': 'ch', 'ш': 'sh', 'щ': 'shch',
  'ъ': '', 'ы': 'y', 'ь': '', 'э': 'e', 'ю': 'yu', 'я': 'ya', 'і': 'i', 'ї': 'yi', 'є': 'ye', 'ґ': 'g',
  'ß': 'ss', 'æ': 'ae', 'œ': 'oe', 'ø': 'o', 'đ': 'd', 'ł': 'l', 'þ': 'th',
};

export type SlugError = 'slug_too_short' | 'slug_too_long' | 'slug_invalid_chars' | 'slug_reserved';

export type SlugCheck = { readonly ok: true } | { readonly ok: false; readonly error: SlugError };

/** Company name -> slug candidate. Returns '' when nothing usable is left (the caller picks a fallback). */
export function slugify(name: string): string {
  let out = '';
  // NFKC first: compatibility forms (fullwidth, ligatures) become plain letters and "й" stays one letter.
  // Lower-casing comes after it ("ẞ" -> "ß"), then transliteration, then NFKD splits accents off Latin letters.
  for (const ch of dropZeroWidth(name.normalize('NFKC')).toLowerCase()) {
    const t = TRANSLIT[ch];
    out += t === undefined ? ch : t;
  }
  return out
    .normalize('NFKD')
    .replace(/[\u0300-\u036f]/g, '')
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, SLUG_MAX_LENGTH)
    .replace(/-+$/g, '');
}

export function validateSlug(slug: string, reserved: readonly string[] = DEFAULT_RESERVED_SLUGS): SlugCheck {
  // Reserved first: two-letter names such as ws and hb are reserved, not merely short.
  if (reserved.includes(slug)) return { ok: false, error: 'slug_reserved' };
  if (slug.length < SLUG_MIN_LENGTH) return { ok: false, error: 'slug_too_short' };
  if (slug.length > SLUG_MAX_LENGTH) return { ok: false, error: 'slug_too_long' };
  // No leading, trailing or doubled hyphens (also rules out the punycode prefix "xn--").
  if (!/^[a-z0-9]+(?:-[a-z0-9]+)*$/.test(slug)) return { ok: false, error: 'slug_invalid_chars' };
  return { ok: true };
}

// The first free valid name among `base`, `base-2`, `base-3`, ...; null when `base` cannot be made valid.
function firstFree(base: string, taken: ReadonlySet<string>, reserved: readonly string[]): string | null {
  if (validateSlug(base, reserved).ok && !taken.has(base)) return base;
  // taken.size + 2 attempts always include a free number.
  for (let n = 2; n <= taken.size + 2; n++) {
    const suffix = `-${n}`;
    const head = base.slice(0, SLUG_MAX_LENGTH - suffix.length).replace(/-+$/g, '');
    const next = `${head}${suffix}`;
    if (validateSlug(next, reserved).ok && !taken.has(next)) return next;
  }
  return null;
}

/**
 * Picks a free valid slug: the candidate itself, otherwise `candidate-2`, `candidate-3`, ...
 * `taken` holds existing slugs in lower case. `fallback` is used when the candidate is empty or cannot be repaired;
 * if the fallback fails too, `workspace` is used. Never throws.
 */
export function suggestSlug(
  candidate: string,
  taken: ReadonlySet<string>,
  fallback: string,
  reserved: readonly string[] = DEFAULT_RESERVED_SLUGS,
): string {
  for (const base of [candidate, fallback, 'workspace']) {
    if (base === '') continue;
    const found = firstFree(base, taken, reserved);
    if (found !== null) return found;
  }
  // Only reachable with a reserved list that blocks everything above; keep the result unique anyway.
  let n = taken.size + 2;
  while (taken.has(`workspace-${n}`)) n++;
  return `workspace-${n}`;
}

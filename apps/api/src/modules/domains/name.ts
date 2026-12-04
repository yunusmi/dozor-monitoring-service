// The form of a domain whose ownership a company confirms (BUSINESS_LOGIC 12), and which hosts a confirmed domain covers.
// Only names that can live in the public DNS are accepted: no IP addresses, no single labels, no special-use names (RFC 6761, 6762,
// 8375, 9476 and the private names in common use). A name of the internal network is refused before anything is resolved.
import { domainToASCII } from 'node:url';

/**
 * Open questions as parameters, the one place to change them:
 * - `unicode` (Q-67, open): whether a domain with non-ASCII letters (.рф) or a punycode label (xn--) is accepted. The contract
 *   DomainName of status pages refuses them today; this module does the same until Q-67 is answered.
 * - `coverage` (open, not in the spec): whether a confirmed domain also covers its subdomains (`example.com` covers
 *   `api.example.com`) or only exactly itself. DNS-based ownership usually covers the whole zone; a file only the host that served it.
 */
export interface DomainRules {
  readonly unicode: 'accept' | 'refuse';
  readonly coverage: { readonly dns: 'subdomains' | 'exact'; readonly file: 'subdomains' | 'exact' };
}

/** PLACEHOLDER of the open questions above (see DomainRules); reported in T-086. */
export const DOMAIN_RULES: DomainRules = Object.freeze({
  unicode: 'refuse',
  coverage: Object.freeze({ dns: 'subdomains', file: 'exact' }),
});

export const MAX_DOMAIN_LENGTH = 253;

const LABEL = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/;
const TLD = /^[a-z]{2,63}$/;
const PUNYCODE_TLD = /^xn--[a-z0-9-]{1,59}$/;

/** Names that never belong to one owner on the public internet, or that resolve only inside a network. */
const SPECIAL_USE: ReadonlySet<string> = new Set([
  'arpa',
  'corp',
  'example',
  'home',
  'internal',
  'intranet',
  'invalid',
  'lan',
  'local',
  'localdomain',
  'localhost',
  'onion',
  'private',
  'test',
]);

export type DomainRefusal = 'domain_invalid' | 'domain_unicode' | 'domain_special_use';

export type ParsedDomain = { readonly ok: true; readonly domain: string } | { readonly ok: false; readonly reason: DomainRefusal };

/**
 * The domain as stored: lower case, without the final dot, ASCII. Anything that is not a plain public DNS name is refused:
 * IP addresses (also the decimal and hex spellings), ports, paths, user info, wildcards, single labels.
 */
export function parseDomain(input: unknown, rules: DomainRules): ParsedDomain {
  if (typeof input !== 'string' || input.length === 0 || input.length > MAX_DOMAIN_LENGTH + 1) return { ok: false, reason: 'domain_invalid' };
  // Only the letters of a name: no spaces, controls, ports, paths, user info, brackets or a percent-encoding to undo.
  if (/[\s\p{Cc}\p{Cf}:/\\@?#%[\]*,;'"<>|`^{}~!$&()+=]/u.test(input)) return { ok: false, reason: 'domain_invalid' };
  const withoutDot = input.endsWith('.') ? input.slice(0, -1) : input;
  // Controls were refused above, so ASCII is the printable range.
  const ascii = /^[\x20-\x7e]*$/.test(withoutDot);
  if (!ascii && rules.unicode === 'refuse') return { ok: false, reason: 'domain_unicode' };
  const name = domainToASCII(withoutDot.toLowerCase());
  if (name.length === 0 || name.length > MAX_DOMAIN_LENGTH) return { ok: false, reason: 'domain_invalid' };
  const labels = name.split('.');
  if (labels.length < 2 || !labels.every((label) => LABEL.test(label))) return { ok: false, reason: 'domain_invalid' };
  const tld = labels.at(-1) ?? '';
  const punycode = labels.some((label) => label.startsWith('xn--'));
  if (punycode && rules.unicode === 'refuse') return { ok: false, reason: 'domain_unicode' };
  // A numeric last label is an IPv4 spelling (`1.2.3.4`, `0x7f.1`); a TLD is letters or an IDN in punycode.
  if (!TLD.test(tld) && !(rules.unicode === 'accept' && PUNYCODE_TLD.test(tld))) return { ok: false, reason: 'domain_invalid' };
  if (SPECIAL_USE.has(tld)) return { ok: false, reason: 'domain_special_use' };
  return { ok: true, domain: name };
}

/** A confirmed domain with the way it was confirmed. */
export interface VerifiedDomain {
  readonly domain: string;
  readonly method: 'dns' | 'file';
}

/**
 * True when `host` (a stored, lower-case name; an IP address never matches) is `domain` itself or, when the rules say so for its
 * method, a name below it. `badexample.com` is never below `example.com`.
 */
export function covers(verified: VerifiedDomain, host: string, rules: DomainRules): boolean {
  if (typeof host !== 'string' || host.length === 0) return false;
  const name = host.endsWith('.') ? host.slice(0, -1).toLowerCase() : host.toLowerCase();
  if (name === verified.domain) return true;
  return rules.coverage[verified.method] === 'subdomains' && name.endsWith(`.${verified.domain}`);
}

/** True when one of the confirmed domains covers `host`. */
export function isHostVerified(verified: readonly VerifiedDomain[], host: string, rules: DomainRules): boolean {
  return verified.some((domain) => covers(domain, host, rules));
}

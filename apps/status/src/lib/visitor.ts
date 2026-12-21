// The visitor's address that this server passes on to the API as X-Forwarded-For (T-408). The API keys its address limit (1200/min)
// by it, so it must be the visitor's own address and never one a visitor can choose.
//  - Astro's clientAddress is the socket's address here: `security.allowedDomains` stays unset (astro.config.mjs, T-294). With it
//    Astro would report the LEFT-most X-Forwarded-For entry, which any client writes itself; visitor.test.ts guards that assumption.
//  - Without STATUS_TRUSTED_PROXIES (PROVISIONAL name, Q-24) the socket address is the visitor, as before. Behind a reverse proxy that
//    is the proxy's address, and every visitor of every page shares the proxy's bucket of the API.
//  - With it, and only for a request whose socket address is a listed proxy, X-Forwarded-For is walked from the right (the rule of
//    Express/proxy-addr that the API follows): every address that is a listed proxy is skipped, the first one that is not is the
//    visitor. Entries to its left are the visitor's own writing and are never looked at.
//  - A malformed entry (not a bare IPv4/IPv6 address: a port, brackets, a zone, a name, an empty item) stops the walk: the visitor
//    is then the nearest listed proxy, never the malformed text. A header longer than MAX_HEADER_CHARS is read from its right end
//    only, and at most MAX_CHAIN entries are walked.
//  - IPv4-mapped IPv6 addresses (::ffff:a.b.c.d, how a dual-stack socket reports IPv4) are compared and passed on as IPv4; IPv6 in its
//    canonical lower-case form.
import { BlockList, isIP, SocketAddress } from 'node:net';
import { ConfigError } from './config';

export const TRUSTED_PROXIES_VAR = 'STATUS_TRUSTED_PROXIES';
/** At most this many entries in STATUS_TRUSTED_PROXIES (the API allows as many in TRUSTED_PROXIES). */
export const MAX_PROXY_ENTRIES = 64;
/** At most this many X-Forwarded-For entries are walked (as the API does for WebSocket upgrades). */
export const MAX_CHAIN = 32;
/** Only this many characters from the right end of X-Forwarded-For are read: 32 IPv6 addresses with separators fit. */
export const MAX_HEADER_CHARS = 2_048;
/** The longest textual address (IPv6 with an embedded IPv4); anything longer is not an address. */
const MAX_ADDRESS_CHARS = 45;
/** The widest block accepted, as in the API: a shorter prefix would trust nearly anybody to name its own address. */
const MIN_PREFIX = { 4: 8, 6: 32 } as const;

/** The IPv4 address inside the canonical form (inet_ntop) of an IPv4-mapped IPv6 address, `::ffff:127.0.0.1`. */
const MAPPED = /^::ffff:(\d{1,3}\.\d{1,3}\.\d{1,3}\.\d{1,3})$/;

/**
 * A bare address in the form this server compares and forwards: IPv4 dotted, IPv4-mapped IPv6 as IPv4, other IPv6 canonical and
 * lower case. Null for anything else (a port, brackets, a zone id, a name, blanks inside, an oversized string).
 */
export function normalizeAddress(raw: string): string | null {
  const text = raw.trim();
  if (text === '' || text.length > MAX_ADDRESS_CHARS || text.includes('%')) return null;
  const version = isIP(text);
  if (version === 4) return text;
  if (version !== 6) return null;
  let canonical: string;
  try {
    canonical = new SocketAddress({ address: text, family: 'ipv6' }).address;
  } catch {
    return null;
  }
  const mapped = MAPPED.exec(canonical)?.[1];
  if (mapped === undefined) return canonical;
  return isIP(mapped) === 4 ? mapped : null;
}

/** The proxies whose X-Forwarded-For is read. Empty: none, the socket address is the visitor. */
export class TrustedProxies {
  static readonly none = new TrustedProxies(new BlockList(), 0);

  private constructor(
    private readonly list: BlockList,
    readonly size: number,
  ) {}

  /**
   * Comma-separated addresses and CIDR blocks of at least /8 (IPv4) or /32 (IPv6), at most 64; an IPv6 block may not overlap the
   * ranges with embedded IPv4 addresses (embedsIPv4). Unset or blank: none. A wrong entry is
   * a ConfigError naming its position, never its text.
   */
  static parse(value: string | undefined): TrustedProxies {
    if (value === undefined || value.trim() === '') return TrustedProxies.none;
    const entries = value.split(',').map((entry) => entry.trim());
    if (entries.length > MAX_PROXY_ENTRIES) throw new ConfigError(`${TRUSTED_PROXIES_VAR}: more than ${MAX_PROXY_ENTRIES} entries`);
    const list = new BlockList();
    for (const [index, entry] of entries.entries()) {
      if (!addEntry(list, entry)) {
        throw new ConfigError(`${TRUSTED_PROXIES_VAR}: entry ${index + 1} is not an address or a CIDR block of at least /8 (IPv4) or /32 (IPv6) outside ::/96, ::ffff:0:0/96 and 64:ff9b::/96`);
      }
    }
    return new TrustedProxies(list, entries.length);
  }

  /** Is this (normalized) address a listed proxy. */
  trusts(address: string): boolean {
    if (this.size === 0) return false;
    const version = isIP(address);
    if (version === 4) return this.list.check(address, 'ipv4');
    if (version === 6) return this.list.check(address, 'ipv6');
    return false;
  }
}

function addEntry(list: BlockList, entry: string): boolean {
  const parts = entry.split('/');
  if (parts.length > 2) return false;
  const [rawAddress = '', prefix] = parts;
  // Validated on the raw text: an IPv4-mapped block (::ffff:10.0.0.0/104) is refused rather than reinterpreted.
  const version = isIP(rawAddress);
  if (version !== 4 && version !== 6) return false;
  if (prefix === undefined) {
    const address = normalizeAddress(rawAddress);
    if (address === null) return false;
    list.addAddress(address, isIP(address) === 4 ? 'ipv4' : 'ipv6');
    return true;
  }
  if (!/^\d{1,3}$/.test(prefix)) return false;
  const bits = Number(prefix);
  if (bits < MIN_PREFIX[version] || bits > (version === 4 ? 32 : 128)) return false;
  const address = normalizeAddress(rawAddress);
  if (address === null || isIP(address) !== version) return false;
  if (version === 6 && bits < 128 && embedsIPv4(address, bits)) return false;
  list.addSubnet(address, bits, version === 4 ? 'ipv4' : 'ipv6');
  return true;
}

/**
 * The IPv6 ranges that carry an IPv4 address in their low 32 bits: IPv4-compatible (::/96), IPv4-mapped (::ffff:0:0/96) and the
 * NAT64 prefix (64:ff9b::/96).
 */
const EMBEDDED_IPV4: readonly (readonly [string, number])[] = [
  ['::', 96],
  ['::ffff:0:0', 96],
  ['64:ff9b::', 96],
];

/**
 * Does the IPv6 block overlap a range with embedded IPv4 addresses. BlockList matches an IPv4 address against an IPv6 block that
 * covers the IPv4-mapped range (`::/32` would trust EVERY IPv4 peer), so such blocks are refused, as is any block that BlockList
 * would match an IPv4 address against.
 */
function embedsIPv4(address: string, bits: number): boolean {
  const block = new BlockList();
  block.addSubnet(address, bits, 'ipv6');
  if (block.check('0.0.0.0', 'ipv4') || block.check('255.255.255.255', 'ipv4')) return true;
  return EMBEDDED_IPV4.some(([network, prefix]) => {
    // the wider of the two contains the network address of the other exactly when they overlap
    if (bits <= prefix) return block.check(network, 'ipv6');
    const range = new BlockList();
    range.addSubnet(network, prefix, 'ipv6');
    return range.check(address, 'ipv6');
  });
}

/** The right-most entries of X-Forwarded-For, nearest first, bounded in characters and count. */
function chainOf(header: string): string[] {
  let text = header;
  let cut = false;
  if (text.length > MAX_HEADER_CHARS) {
    text = text.slice(-MAX_HEADER_CHARS);
    cut = true;
  }
  const entries = text.split(',');
  // the left-most piece of a cut header may be half an address: never read it
  if (cut) entries.shift();
  return entries.slice(-MAX_CHAIN).reverse();
}

/**
 * The visitor's address: the socket's, or, when the socket is a listed proxy, the nearest X-Forwarded-For entry that is not a listed
 * proxy. Null when the socket address is unknown or not an address (nothing is forwarded then).
 */
export function visitorAddress(socket: string | null, forwardedFor: string | null, trusted: TrustedProxies): string | null {
  const peer = socket === null ? null : normalizeAddress(socket);
  if (peer === null || !trusted.trusts(peer)) return peer;
  if (forwardedFor === null || forwardedFor.trim() === '') return peer;
  let nearest = peer;
  for (const entry of chainOf(forwardedFor)) {
    const address = normalizeAddress(entry);
    // a malformed entry ends the walk: the last address a listed proxy vouched for stands
    if (address === null) return nearest;
    if (!trusted.trusts(address)) return address;
    nearest = address;
  }
  return nearest;
}

let parsedRaw: string | undefined;
let parsed: TrustedProxies = TrustedProxies.none;
let loggedRaw: string | undefined;

/**
 * STATUS_TRUSTED_PROXIES of the environment, read on every call (the same build runs behind any proxy) and parsed once per value. A
 * broken value is logged once (position only) and trusts no proxy: forwarded headers are then ignored, never followed.
 */
export function trustedProxiesFromEnv(env: Readonly<Record<string, string | undefined>> = process.env): TrustedProxies {
  const raw = env[TRUSTED_PROXIES_VAR];
  if (raw === parsedRaw) return parsed;
  let next: TrustedProxies;
  try {
    next = TrustedProxies.parse(raw);
  } catch (error) {
    if (!(error instanceof ConfigError)) throw error;
    if (loggedRaw !== raw) {
      loggedRaw = raw;
      console.error(`[status] configuration error: ${error.message}; no proxy is trusted`);
    }
    next = TrustedProxies.none;
  }
  parsedRaw = raw;
  parsed = next;
  return next;
}

/** What pages, endpoints and the middleware have: the request and Astro's clientAddress (a getter that throws when unknown). */
export interface VisitorContext {
  readonly request: Request;
  readonly clientAddress: string;
}

/** The address to pass on as X-Forwarded-For for this request (null: nothing is passed on). */
export function visitorAddressOf(context: VisitorContext, env: Readonly<Record<string, string | undefined>> = process.env): string | null {
  let socket: string | null;
  try {
    socket = context.clientAddress;
  } catch {
    // not known to the adapter
    socket = null;
  }
  return visitorAddress(socket, context.request.headers.get('x-forwarded-for'), trustedProxiesFromEnv(env));
}

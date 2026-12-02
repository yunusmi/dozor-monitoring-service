// Random bearer tokens: `dz_<kind>_` + 43 base62 characters (256 random bits) + 6 base62 characters of checksum.
// 256 bits cannot be guessed, so a plain SHA-256 is enough for storage; no salt and no slow hash are needed.
import { randomBytes } from 'node:crypto';
import { types } from 'node:util';
import { base62, equalBytes } from '../internal/bytes.ts';
import { sha256 } from '../internal/primitives.ts';
import { Secret } from '../redact/secret.ts';

/** agent, ci, terraform and read come from the mockups. No prefix is the beginning of another one. */
export const TOKEN_PREFIXES = {
  agent: 'dz_agent_',
  ci: 'dz_ci_',
  terraform: 'dz_tf_',
  read: 'dz_rd_',
  heartbeat: 'dz_hb_',
  invite: 'dz_inv_',
  passwordReset: 'dz_rst_',
  /** One-time acknowledgement from a push notification or a Telegram button. */
  ack: 'dz_ack_',
  session: 'dz_ses_',
  access: 'dz_at_',
  refresh: 'dz_rt_',
  pairing: 'dz_pair_',
  subscription: 'dz_sub_',
} as const;

export type TokenKind = keyof typeof TOKEN_PREFIXES;

export interface IssuedToken {
  /** Shown or sent once, never stored. */
  readonly token: Secret<string>;
  /** 32 bytes of SHA-256, the only thing to store. */
  readonly hash: Buffer;
  /** For lists in the interface, safe to store. */
  readonly mask: string;
}

export interface ParsedToken {
  readonly kind: TokenKind;
  /** Look the row up by this hash. */
  readonly hash: Buffer;
}

const RANDOM_BYTES = 32;
const RANDOM_LENGTH = 43;
const CHECKSUM_LENGTH = 6;
const BODY = new RegExp(`^[0-9A-Za-z]{${RANDOM_LENGTH + CHECKSUM_LENGTH}}$`);
const BULLETS = '•'.repeat(8);
const KINDS: ReadonlyMap<string, TokenKind> = new Map<string, TokenKind>([
  ['agent', 'agent'],
  ['ci', 'ci'],
  ['tf', 'terraform'],
  ['rd', 'read'],
  ['hb', 'heartbeat'],
  ['inv', 'invite'],
  ['rst', 'passwordReset'],
  ['ack', 'ack'],
  ['ses', 'session'],
  ['at', 'access'],
  ['rt', 'refresh'],
  ['pair', 'pairing'],
  ['sub', 'subscription'],
]);

/** 32 bits of a separate hash: finds typos, is not a protection (anybody can compute it). */
function checksum(head: string): string {
  return base62(sha256(`dozor/token-checksum/v1\n${head}`).subarray(0, 4), CHECKSUM_LENGTH);
}

function maskOf(prefix: string, token: string): string {
  return `${prefix}${BULLETS}${token.slice(-4)}`;
}

export function issueToken(kind: TokenKind): IssuedToken {
  if (!Object.hasOwn(TOKEN_PREFIXES, kind)) throw new TypeError('unknown token kind');
  const prefix = TOKEN_PREFIXES[kind];
  const head = prefix + base62(randomBytes(RANDOM_BYTES), RANDOM_LENGTH);
  const token = head + checksum(head);
  return { token: new Secret(token), hash: sha256(token), mask: maskOf(prefix, token) };
}

function split(input: unknown): { kind: TokenKind; prefix: string; token: string } | null {
  if (typeof input !== 'string' || input.length > 64) return null;
  const match = /^dz_([a-z]{2,10})_/.exec(input);
  const kind = KINDS.get(match?.[1] ?? '');
  if (match === null || kind === undefined) return null;
  const prefix = match[0];
  if (!BODY.test(input.slice(prefix.length))) return null;
  const head = input.slice(0, -CHECKSUM_LENGTH);
  return input === head + checksum(head) ? { kind, prefix, token: input } : null;
}

/**
 * Checks form, kind and checksum of an untrusted token without a database query and returns the hash to look up.
 * Null for everything else, never throws. No white space is stripped. A non-null result is NOT an authentication.
 */
export function parseToken(input: unknown, ...allowed: readonly [TokenKind, ...TokenKind[]]): ParsedToken | null {
  const parts = split(input);
  if (parts === null || !allowed.includes(parts.kind)) return null;
  return { kind: parts.kind, hash: sha256(parts.token) };
}

/** Compares with the stored hash in constant time. False for any malformed token or hash, never throws. */
export function verifyToken(input: unknown, kind: TokenKind, storedHash: unknown): boolean {
  const parsed = parseToken(input, kind);
  return parsed !== null && types.isUint8Array(storedHash) && equalBytes(parsed.hash, storedHash);
}

/** `dz_ci_••••••••7f2a`. Bullets only for anything that is not a token of ours: a part of it could be a secret. */
export function maskToken(input: unknown): string {
  const parts = split(input);
  return parts === null ? BULLETS : maskOf(parts.prefix, parts.token);
}

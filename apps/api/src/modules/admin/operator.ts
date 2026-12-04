// The operator of Dozor (Q5 super-admin panel) is a principal of its own: a separate credential (`dz_op_...`), checked against a
// registry of operators that the operator of the installation provides. It is never derived from a company role: nothing here reads
// memberships, and `requireOperator` accepts only a principal this file made from such a credential. An owner of every company is
// still no operator; an operator is no member of any company.
// Not wired yet (README.md): the foundation has no `operator` principal or auth way, and the registry has no home (Q-24).
import { createHash, timingSafeEqual } from 'node:crypto';
import { ApiError } from '../../app/index.ts';

export const OPERATOR_PREFIX = 'dz_op_';
/** 32 random bytes in base64url after the prefix. */
const CREDENTIAL = /^dz_op_[A-Za-z0-9_-]{43}$/;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
/** More entries are a configuration error, not a registry. */
export const MAX_OPERATORS = 50;

export interface OperatorEntry {
  readonly operatorId: string;
  /** SHA-256 of the whole credential; the credential itself is never stored. */
  readonly credentialSha256: Buffer;
  readonly disabled: boolean;
}

export interface OperatorPrincipal {
  readonly kind: 'operator';
  readonly operatorId: string;
}

/** Principals made by `OperatorAuthenticator` from a valid credential; nothing else is an operator. */
const MINTED = new WeakMap<object, OperatorPrincipal>();

const sha256 = (text: string): Buffer => createHash('sha256').update(text, 'utf8').digest();

const unauthenticated = (): ApiError => new ApiError('unauthenticated', 'not signed in');

function validEntries(entries: readonly OperatorEntry[]): readonly OperatorEntry[] {
  if (entries.length > MAX_OPERATORS) throw new RangeError('operators: a list of at most 50 entries');
  const ids = new Set<string>();
  for (const entry of entries) {
    if (typeof entry.operatorId !== 'string' || !UUID.test(entry.operatorId)) throw new RangeError('operators: operatorId must be a lower-case uuid');
    if (!Buffer.isBuffer(entry.credentialSha256) || entry.credentialSha256.length !== 32) throw new RangeError('operators: credentialSha256 must be 32 bytes');
    if (typeof entry.disabled !== 'boolean') throw new RangeError('operators: disabled must be true or false');
    if (ids.has(entry.operatorId)) throw new RangeError('operators: an operator twice');
    ids.add(entry.operatorId);
  }
  return entries.map((entry) => Object.freeze({ ...entry, credentialSha256: Buffer.from(entry.credentialSha256) }));
}

export class OperatorAuthenticator {
  readonly #entries: readonly OperatorEntry[];

  constructor(entries: readonly OperatorEntry[]) {
    this.#entries = validEntries(entries);
  }

  /**
   * Null: the request carries no operator credential (another way may recognise it). A credential that is there but malformed,
   * unknown or disabled is `unauthenticated`, never a fall-through. The comparison runs over every entry (no early exit).
   */
  authenticate(authorization: string | readonly string[] | undefined): OperatorPrincipal | null {
    if (authorization === undefined) return null;
    if (typeof authorization !== 'string') throw unauthenticated();
    const match = /^Bearer (\S+)$/.exec(authorization);
    if (match === null || !(match[1] ?? '').startsWith(OPERATOR_PREFIX)) return null;
    const credential = match[1] ?? '';
    if (!CREDENTIAL.test(credential)) throw unauthenticated();
    const digest = sha256(credential);
    let found: OperatorEntry | null = null;
    for (const entry of this.#entries) {
      if (timingSafeEqual(entry.credentialSha256, digest) && found === null) found = entry;
    }
    if (found === null || found.disabled) throw unauthenticated();
    const principal: OperatorPrincipal = Object.freeze({ kind: 'operator', operatorId: found.operatorId });
    MINTED.set(principal, principal);
    return principal;
  }
}

/**
 * The guard of every operator route: only a principal made from an operator credential passes. A person of any company role, an
 * API token, or an object that only looks like an operator is answered like a route that does not exist.
 */
export function requireOperator(principal: unknown): OperatorPrincipal {
  const minted = typeof principal === 'object' && principal !== null ? MINTED.get(principal) : undefined;
  if (minted !== undefined) return minted;
  throw new ApiError('not_found', 'no such endpoint');
}

/** The SHA-256 to put in the registry for a credential (for the tool that issues credentials). */
export function credentialDigest(credential: string): Buffer {
  if (!CREDENTIAL.test(credential)) throw new RangeError('not an operator credential');
  return sha256(credential);
}

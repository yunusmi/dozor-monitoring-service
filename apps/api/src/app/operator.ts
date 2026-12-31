// The operator of the installation (Q-24, Q-98, T-197, T-198): a principal of its own, never a person of a company. Its credential
// (`Authorization: Bearer dz_op_<43 base64url>`) is checked against the operators registry of the operator database (role dozor_operator,
// DATABASE_OPERATOR_URL) by its SHA-256 only; nothing here reads users, sessions, memberships or API tokens. The routes of the operator
// API (descriptors of @dozor/contracts/admin, `audience: 'operator'`) are a request target of their own:
//   - on an operator route only this credential counts: none (a session cookie, an app or API token, nobody) is `not_found`, as if the
//     route did not exist; a credential of the operator form that is malformed, unknown or disabled is `unauthenticated`; without an
//     operator database the API answers `unavailable` to an operator credential (the routes of companies keep working);
//   - on every other route an Authorization header that carries an operator credential is `not_found`: it is never offered to the
//     authenticators of persons, tokens or agents.
// Issuing, rotating and disabling credentials is the server command of modules/admin/cli (audited), never a route.
import { createHash } from 'node:crypto';
import type { IncomingHttpHeaders } from 'node:http';
import { isIPv4 } from 'node:net';
import { OPERATOR_CREDENTIAL_PATTERN } from '@dozor/contracts/admin';
import type { OperatorDatabase, OperatorScope } from '@dozor/database/client';
import type { OperatorModels } from '@dozor/database/models/operator';
import { ApiError } from './errors.ts';

export type OperatorApiDatabase = OperatorDatabase<OperatorModels>;
export type OperatorApiScope = OperatorScope<OperatorModels>;

/**
 * The admin panel is a separate reverse proxy with a fixed IPv4 address. Match the TCP peer, never Host, Origin,
 * X-Forwarded-For or Express's derived client address. Even a valid operator key on the tenant proxy must yield 404.
 * The source checkout uses loopback for Vite and tests. An unconfigured production deployment stays closed.
 */
export function operatorPeerAllowed(peer: string | undefined, env: Readonly<Record<string, string | undefined>>): boolean {
  if (peer === undefined) return false;
  const ip = peer.startsWith('::ffff:') ? peer.slice(7) : peer;
  const configured = env['OPERATOR_PROXY_IP'];
  if (configured !== undefined) return isIPv4(configured) && ip === configured;
  return env['NODE_ENV'] !== 'production' && (ip === '127.0.0.1' || ip === '::1');
}

export interface OperatorPrincipal {
  readonly kind: 'operator';
  readonly operatorId: string;
}

/** What the Authorization header says about an operator credential. */
export type OperatorCredential =
  | { readonly kind: 'none' }
  /** The header carries `dz_op_` but not exactly one well-formed credential after `Bearer`. */
  | { readonly kind: 'malformed' }
  | { readonly kind: 'credential'; readonly digest: Buffer };

/**
 * A credential that starts with the operator prefix, in any case, with or without a scheme before it (`Bearer`, `bearer`, `Token`, none):
 * such a header is never shown to the authenticators of a company. Only the start of the credential counts: the random part of another
 * token may contain the letters anywhere.
 */
const NAMES_OPERATOR = /^[ \t]*(?:\S+[ \t]+)?dz_op_/i;
const BEARER = /^Bearer[ \t]+(\S+)[ \t]*$/i;

export const operatorNotFound = (): ApiError => new ApiError('not_found', 'no such endpoint');
const unauthenticated = (): ApiError => new ApiError('unauthenticated', 'not signed in');

/** The SHA-256 of a credential of the operator form; the registry stores nothing else. Throws RangeError for anything else. */
export function credentialDigest(credential: string): Buffer {
  if (!OPERATOR_CREDENTIAL_PATTERN.test(credential)) throw new RangeError('not an operator credential');
  return createHash('sha256').update(credential, 'utf8').digest();
}

/** The operator credential of a request, if any. Only the Authorization header is read (a cookie or a query never carries one). */
export function operatorCredentialOf(headers: IncomingHttpHeaders): OperatorCredential {
  const header: unknown = headers.authorization;
  // Node joins nothing for Authorization (a repeated one keeps the first): anything but a string is no credential of any kind.
  if (typeof header !== 'string' || !NAMES_OPERATOR.test(header)) return { kind: 'none' };
  const value = BEARER.exec(header)?.[1];
  if (value === undefined || !OPERATOR_CREDENTIAL_PATTERN.test(value)) return { kind: 'malformed' };
  return { kind: 'credential', digest: credentialDigest(value) };
}

/** True when the request names an operator credential in any form: a route of a company answers it `not_found`. */
export function carriesOperatorCredential(headers: IncomingHttpHeaders): boolean {
  return operatorCredentialOf(headers).kind !== 'none';
}

/** The operator whose credential has this SHA-256, or null. A disabled one is returned as such: the caller refuses it. */
export async function findOperatorByDigest(
  database: OperatorApiDatabase,
  digest: Buffer,
): Promise<{ readonly operatorId: string; readonly disabled: boolean } | null> {
  return database.lookup(digest, async ({ models, transaction }) => {
    const rows = await models.Operator.findAll({ where: { credentialHash: digest }, attributes: ['id', 'disabledAt'], limit: 2, transaction });
    // The column is unique; two rows would be a broken registry, never "the first one".
    if (rows.length > 1) throw new ApiError('unauthenticated', 'not signed in');
    const [row] = rows;
    return row === undefined ? null : { operatorId: row.id, disabled: row.disabledAt !== null };
  });
}

/**
 * The operator of a request to an operator route. Throws `not_found` when the request carries no operator credential (whoever else it
 * is), `unavailable` when the installation has no operator database, `unauthenticated` for a malformed, unknown or disabled credential.
 */
export async function authenticateOperator(database: OperatorApiDatabase | null, headers: IncomingHttpHeaders): Promise<OperatorPrincipal> {
  const credential = operatorCredentialOf(headers);
  if (credential.kind === 'none') throw operatorNotFound();
  if (database === null) throw new ApiError('unavailable', 'the operator API is not configured on this server');
  if (credential.kind === 'malformed') throw unauthenticated();
  const found = await findOperatorByDigest(database, credential.digest);
  if (found === null || found.disabled) throw unauthenticated();
  return { kind: 'operator', operatorId: found.operatorId };
}

/**
 * The operator read again in the transaction of the request: one disabled (or gone) since the guard is refused, and nothing it did in
 * this request commits.
 */
export async function assertOperatorActive(scope: OperatorApiScope): Promise<void> {
  const row = await scope.models.Operator.findOne({ where: { id: scope.operatorId }, attributes: ['id', 'disabledAt'], transaction: scope.transaction });
  if (row === null || row.disabledAt !== null) throw unauthenticated();
}

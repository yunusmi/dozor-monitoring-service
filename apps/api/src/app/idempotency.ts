// Idempotency-Key on the tables of T-022: idempotency_keys (company and actor) and account_idempotency_keys (account).
// The row is inserted FIRST, in the transaction of the change: a second request with the same key waits on the primary key until the
// first one ends, then finds the finished row and gets the stored answer. A key used for another request is a client error.
// A call without a person or a token (sign-up, login, heartbeat, agent) has no table: the key is accepted and has no effect.
// Q-54 (open), PLACEHOLDER until answered: a repeated key whose answer was not stored (a one-time secret, or an answer over
// MAX_STORED_BYTES) gets 409 `idempotency_in_progress` with the same neutral message as a request that is still running. It says
// neither that the request was done nor what it returned; the answer of Q-54 replaces `notRepeatable` only.
// The request hash (T-173) is an HMAC under the keyring label dozor/v1/mac/idempotency (@dozor/crypto/hmac): a body may carry a
// secret value, and a bare hash kept for a day could be searched with a list of candidates. Rows written before T-173 hold the bare
// SHA-256 of the same canonical text; `RequestHash.matches` still accepts it. Every row expires IDEMPOTENCY_TTL_MS after its insert
// (expired rows are deleted before any compare), so 24 h after the last instance of the old release stopped writing, only MACs are
// left and the legacy compare never matches again; it can then be deleted. During a rolling deploy an instance of the OLD release
// compares its SHA-256 against a MAC row written by a new one: a retry of the same request that reaches it gets 409
// `idempotency_conflict` (README.md, "Idempotency-Key and the keyring").
import { createHash } from 'node:crypto';
import { IdempotencyKey as IdempotencyKeyHeader } from '@dozor/contracts/common';
import { idempotencyMac, matchesIdempotencyMac } from '@dozor/crypto/hmac';
import type { Keyring } from '@dozor/crypto/keyring';
import { DbError, type TenantScope, type UserScope } from '@dozor/database/client';
import type { Json } from '@dozor/database/models/core';
import { ApiError } from './errors.ts';
import type { ApiModels } from './tokens.ts';

export const IDEMPOTENCY_HEADER = 'idempotency-key';
/** How long a key is remembered. */
export const IDEMPOTENCY_TTL_MS = 24 * 60 * 60 * 1000;
/** A stored answer larger than this is not stored (the column takes 1 MiB). */
export const MAX_STORED_BYTES = 512 * 1024;

/** A stored answer; `body` undefined when the endpoint does not store answers (a one-time secret) or it was too large. */
export interface StoredAnswer {
  readonly status: number;
  readonly body: Json | undefined;
  readonly stored: boolean;
}

export type IdempotencyOwner =
  | { readonly table: 'company'; readonly scope: TenantScope<ApiModels>; readonly actorType: 'user' | 'token'; readonly actorId: string }
  | { readonly table: 'account'; readonly scope: UserScope<ApiModels> };

/** Q-54 placeholder (see the top): the same answer for "still running" and "done, answer not kept". */
export function notRepeatable(): ApiError {
  return new ApiError('idempotency_in_progress', 'a request with this Idempotency-Key is running or cannot be repeated');
}

/** The header value, validated by the contract; undefined when absent. */
export function readIdempotencyKey(header: string | readonly string[] | undefined): string | undefined {
  if (header === undefined) return undefined;
  if (typeof header !== 'string' || !IdempotencyKeyHeader.safeParse(header).success) {
    throw new ApiError('validation_failed', 'Idempotency-Key must be 8..255 printable ASCII characters', { field: 'header.idempotency-key' });
  }
  return header;
}

/** JSON with sorted keys: the same request gives the same hash whatever the order of its keys. */
export function canonicalJson(value: unknown): string {
  if (value === undefined) return 'null';
  if (value === null || typeof value !== 'object') return JSON.stringify(value) ?? 'null';
  if (Array.isArray(value)) return `[${(value as readonly unknown[]).map(canonicalJson).join(',')}]`;
  const keys = Object.keys(value).sort();
  return `{${keys.map((key) => `${JSON.stringify(key)}:${canonicalJson((value as Record<string, unknown>)[key])}`).join(',')}}`;
}

export const sha256 = (text: string): Buffer => createHash('sha256').update(text, 'utf8').digest();

/**
 * Body fields whose VALUE never enters the request hash, by endpoint id (T-319): a credential of a third party that the request only
 * passes on, the token of a URL import (Grafana, Prometheus, PagerDuty). Before T-173 the request hash was a bare SHA-256 kept at least
 * IDEMPOTENCY_TTL_MS: the hash of a body whose only unknown is a token could be searched with a list of tokens. The hash is keyed now;
 * the token stays out of it all the same (a leaked keyring would otherwise reopen that search).
 * Such a field is replaced by UNHASHED_VALUE when the body has it as its own key: whether it was sent still counts, its value does not.
 * Only these top-level keys of these endpoints change; every other field and every other endpoint is hashed exactly as sent.
 * Semantics: a repeated key with the same request and ANOTHER token is the same request. Its stored answer is replayed (the key
 * belongs to one caller of one company, who got that answer already) and the new token is not used; a request that failed (a
 * refused token) left no key, so the same key with a corrected token runs.
 */
const UNHASHED_BODY_FIELDS: ReadonlyMap<string, readonly string[]> = new Map([
  ['imports.apply', Object.freeze(['token'])],
  ['imports.dryRun', Object.freeze(['token'])],
  // T-420: the factor of the owner's step-up; a password or a code never enters a stored hash (a leaked keyring would let a list of
  // passwords be tried against it). Which factor was sent still counts.
  ['orgs.transferOwnership', Object.freeze(['current_password', 'code', 'backup_code'])],
  // T-420, the same problem: the current and the new password of a password change.
  ['me.password.change', Object.freeze(['current_password', 'password'])],
]);

/** What an unhashed field is hashed as. */
export const UNHASHED_VALUE = '[unhashed]';

/** The body fields of an endpoint that are hashed as UNHASHED_VALUE (none for most). */
export function unhashedFields(endpointId: string): readonly string[] {
  return UNHASHED_BODY_FIELDS.get(endpointId) ?? [];
}

/** The body as it is hashed: the unhashed fields of the endpoint replaced, the rest untouched (a body that is not an object as it is). */
export function hashedBody(endpointId: string, body: unknown): unknown {
  const fields = unhashedFields(endpointId);
  if (fields.length === 0 || typeof body !== 'object' || body === null || Array.isArray(body)) return body;
  const copy: Record<string, unknown> = { ...(body as Record<string, unknown>) };
  for (const field of fields) if (Object.hasOwn(copy, field)) copy[field] = UNHASHED_VALUE;
  return copy;
}

export interface HashedInput {
  readonly params: unknown;
  readonly query: unknown;
  readonly body: unknown;
}

/** The request as one canonical text: endpoint, params, query and the body with its unhashed fields replaced. */
export function canonicalRequest(endpointId: string, input: HashedInput): string {
  return canonicalJson({ endpoint: endpointId, params: input.params, query: input.query, body: hashedBody(endpointId, input.body) });
}

/** The hash rows held before T-173: the bare SHA-256 of the canonical request. Only compared, never written. */
export function legacyRequestHash(endpointId: string, input: HashedInput): Buffer {
  return sha256(canonicalRequest(endpointId, input));
}

/** The hash of one request: `stored` is written to a new row; `matches` checks the hash of an existing row. */
export class RequestHash {
  readonly #keyring: Keyring;
  readonly #canonical: string;
  /** The MAC under the active key of the keyring (32 bytes, the column checks the length). */
  readonly stored: Buffer;

  constructor(keyring: Keyring, canonical: string) {
    this.#keyring = keyring;
    this.#canonical = canonical;
    this.stored = idempotencyMac(keyring, canonical);
  }

  /** The MAC under any key of the keyring (rows from before a rotation), or the legacy SHA-256 (rows from before T-173). */
  matches(stored: Buffer): boolean {
    return matchesIdempotencyMac(this.#keyring, this.#canonical, stored) || sha256(this.#canonical).equals(stored);
  }
}

export function requestHash(keyring: Keyring, endpointId: string, input: HashedInput): RequestHash {
  return new RequestHash(keyring, canonicalRequest(endpointId, input));
}

interface KeyRow {
  readonly endpoint: string;
  readonly requestHash: Buffer;
  readonly responseStatus: number | null;
  readonly responseBody: Json;
  readonly completedAt: Date | null;
  readonly expiresAt: Date;
  destroy(options: { transaction: unknown }): Promise<void>;
}

/** One key of one request. `begin` before the handler, `complete` after it, both in the transaction of the change. */
export class IdempotentCall {
  readonly #owner: IdempotencyOwner;
  readonly #keyHash: Buffer;
  readonly #endpointId: string;
  readonly #requestHash: RequestHash;
  readonly #now: Date;

  constructor(owner: IdempotencyOwner, key: string, endpointId: string, hash: RequestHash, now: Date) {
    this.#owner = owner;
    this.#keyHash = sha256(key);
    this.#endpointId = endpointId;
    this.#requestHash = hash;
    this.#now = now;
  }

  #where(): Record<string, unknown> {
    const owner = this.#owner;
    return owner.table === 'company'
      ? { orgId: owner.scope.orgId, actorType: owner.actorType, actorId: owner.actorId, keyHash: this.#keyHash }
      : { userId: owner.scope.userId, keyHash: this.#keyHash };
  }

  async #insert(): Promise<void> {
    const owner = this.#owner;
    const { models, transaction } = owner.scope;
    const row = {
      keyHash: this.#keyHash,
      endpoint: this.#endpointId,
      requestHash: this.#requestHash.stored,
      expiresAt: new Date(this.#now.getTime() + IDEMPOTENCY_TTL_MS),
    };
    await owner.scope.savepoint(async () => {
      if (owner.table === 'company') {
        await models.IdempotencyKey.create(
          { ...row, orgId: owner.scope.orgId, actorType: owner.actorType, actorId: owner.actorId },
          { transaction },
        );
      } else {
        await models.AccountIdempotencyKey.create({ ...row, userId: owner.scope.userId }, { transaction });
      }
    });
  }

  async #find(): Promise<KeyRow | null> {
    const { models, transaction } = this.#owner.scope;
    const model = this.#owner.table === 'company' ? models.IdempotencyKey : models.AccountIdempotencyKey;
    const found: unknown = await (model as typeof models.IdempotencyKey).findOne({ where: this.#where(), transaction });
    return found === null ? null : (found as KeyRow);
  }

  /** Null: go on and run the handler. An answer: the same request ran before, send this instead. */
  async begin(): Promise<StoredAnswer | null> {
    for (let attempt = 0; attempt < 2; attempt += 1) {
      try {
        await this.#insert();
        return null;
      } catch (error) {
        if (!(error instanceof DbError) || error.code !== 'unique_violation') throw error;
      }
      const row = await this.#find();
      if (row === null) continue;
      if (row.expiresAt.getTime() <= this.#now.getTime()) {
        await row.destroy({ transaction: this.#owner.scope.transaction });
        continue;
      }
      if (row.endpoint !== this.#endpointId || !this.#requestHash.matches(row.requestHash)) {
        throw new ApiError('idempotency_conflict', 'this Idempotency-Key was used for another request', { field: 'header.idempotency-key' });
      }
      if (row.completedAt === null || row.responseStatus === null) {
        throw notRepeatable();
      }
      const stored = row.responseBody !== null || row.responseStatus === 204;
      return { status: row.responseStatus, body: row.responseBody ?? undefined, stored };
    }
    throw notRepeatable();
  }

  /**
   * Forgets a key that was never completed, as the rollback of a failed request does: a detached probe (probe-steps.ts) commits its
   * key in step 1, and when step 2 or 3 fails the same key must run again. A completed key (another answer) is left alone.
   */
  async abandon(): Promise<void> {
    const { models, transaction } = this.#owner.scope;
    const options = { where: { ...this.#where(), completedAt: null, endpoint: this.#endpointId, requestHash: this.#requestHash.stored }, transaction };
    if (this.#owner.table === 'company') await models.IdempotencyKey.destroy(options);
    else await models.AccountIdempotencyKey.destroy(options);
  }

  /** Marks the key done; the answer is kept only when `store` and it fits. */
  async complete(status: number, body: unknown, store: boolean): Promise<void> {
    let kept: Json = null;
    if (store && body !== undefined) {
      const text = JSON.stringify(body);
      if (Buffer.byteLength(text) <= MAX_STORED_BYTES) kept = JSON.parse(text) as Json;
    }
    const { models, transaction } = this.#owner.scope;
    const values = { responseStatus: status, responseBody: kept, completedAt: this.#now };
    const options = { where: this.#where(), transaction };
    const [count] =
      this.#owner.table === 'company'
        ? await models.IdempotencyKey.update(values, options)
        : await models.AccountIdempotencyKey.update(values, options);
    if (count !== 1) throw new DbError('unknown');
  }
}

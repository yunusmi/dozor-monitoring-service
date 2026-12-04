// audit_log of every mutation. A handler records what it changed with plain snapshots (`auditSnapshot(row, [...attributes])` or its
// own object), never a model instance and never `toJSON` of one. The diff is built here: secret-looking keys are dropped, values are
// made JSON, bounded and redacted, and the whole is cut to the bounds of the contract (JsonPayload) and a byte limit BEFORE the insert.
import type { AUDIT_SOURCES } from '@dozor/contracts/common';
import { isBoundedJsonObject, type JsonObject, type JsonValue } from '@dozor/contracts/common';
import { createRedactor } from '@dozor/crypto/redact';
import type { TenantScope, UserScope } from '@dozor/database/client';
import { FoundationError } from './errors.ts';
import type { ApiModels } from './tokens.ts';

/** Who acts, as audit_log stores it. */
export interface AuditActor {
  readonly type: 'user' | 'token' | 'system';
  /** Null only for `system`. */
  readonly id: string | null;
  readonly source: (typeof AUDIT_SOURCES)[number];
}

export interface AuditEntry {
  /** Default: the endpoint id (`services.create`). */
  readonly action?: string;
  readonly objectType: string;
  readonly objectId?: string | null;
  readonly envId?: string | null;
  /** Plain snapshots of the object before and after; only what differs goes into the diff. */
  readonly before?: Readonly<Record<string, unknown>> | null;
  readonly after?: Readonly<Record<string, unknown>> | null;
}

/** Serialised bytes of a diff; far below the 1 MiB CHECK of the column. */
export const MAX_DIFF_BYTES = 64 * 1024;
const MAX_DEPTH = 6;
const MAX_ENTRIES = 100;
const MAX_STRING = 2_000;
const TRUNCATED_DIFF: JsonObject = { truncated: true };

// Lower-case, without `_` and `-`. A key that ends with one of these never reaches the audit log: hashes, envelopes and MACs of the
// database, stored answers, and what a request may carry in clear.
const SECRET_SUFFIXES = [
  'hash',
  'enc',
  'mac',
  'responsebody',
  'password',
  'passwd',
  'passphrase',
  'token',
  'tokens',
  'secret',
  'apikey',
  'privatekey',
  'value',
  'values',
  'otp',
  'backupcode',
  'backupcodes',
  'authorization',
  'cookie',
] as const;

export function isSecretKey(key: string): boolean {
  const flat = key.toLowerCase().replace(/[_-]/g, '');
  return SECRET_SUFFIXES.some((suffix) => flat.endsWith(suffix));
}

function isPlain(value: object): boolean {
  const proto: unknown = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}

/** A value to JSON, bounded; secret keys dropped. A class instance (a model row) is a defect of the caller. */
function toJson(value: unknown, depth: number): JsonValue | undefined {
  if (value === null) return null;
  switch (typeof value) {
    case 'string':
    case 'boolean':
      return value;
    case 'number':
      return Number.isFinite(value) ? value : null;
    case 'bigint':
      return value.toString();
    case 'undefined':
    case 'function':
    case 'symbol':
      return undefined;
    default:
      break;
  }
  if (value instanceof Date) return Number.isNaN(value.getTime()) ? null : value.toISOString();
  if (ArrayBuffer.isView(value) || value instanceof ArrayBuffer) return undefined;
  if (depth >= MAX_DEPTH) return '[nested]';
  if (Array.isArray(value)) {
    const items: JsonValue[] = [];
    for (const item of (value as readonly unknown[]).slice(0, MAX_ENTRIES)) items.push(toJson(item, depth + 1) ?? null);
    return items;
  }
  if (!isPlain(value)) throw new FoundationError('audit takes plain snapshots (auditSnapshot), never a model instance');
  const out: Record<string, JsonValue> = {};
  let count = 0;
  for (const key of Object.keys(value)) {
    if (count >= MAX_ENTRIES) break;
    if (isSecretKey(key) || key === '__proto__') continue;
    const item = toJson((value as Record<string, unknown>)[key], depth + 1);
    if (item === undefined) continue;
    Object.defineProperty(out, key, { value: item, enumerable: true, writable: true, configurable: true });
    count += 1;
  }
  return out;
}

const redactDiff = createRedactor({ maxDepth: MAX_DEPTH + 2, maxEntries: MAX_ENTRIES, maxNodes: 4_000, maxString: MAX_STRING });

function jsonObject(value: Readonly<Record<string, unknown>> | null | undefined): Record<string, JsonValue> | null {
  if (value === null || value === undefined) return null;
  const json = toJson(value, 1);
  return json !== null && typeof json === 'object' && !Array.isArray(json) ? json : null;
}

const sameJson = (a: JsonValue | undefined, b: JsonValue | undefined): boolean => JSON.stringify(a) === JSON.stringify(b);

/**
 * `{before, after}` with the keys that differ (all keys for a creation or a deletion), or null when nothing is known. Always within
 * JsonPayload and MAX_DIFF_BYTES: a diff that does not fit becomes `{truncated: true}`.
 */
export function buildDiff(
  before: Readonly<Record<string, unknown>> | null | undefined,
  after: Readonly<Record<string, unknown>> | null | undefined,
): JsonObject | null {
  const b = jsonObject(before);
  const a = jsonObject(after);
  if (b === null && a === null) return null;
  const keys = new Set([...Object.keys(b ?? {}), ...Object.keys(a ?? {})]);
  const changedBefore: Record<string, JsonValue> = {};
  const changedAfter: Record<string, JsonValue> = {};
  for (const key of keys) {
    const was = b?.[key];
    const now = a?.[key];
    if (b !== null && a !== null && sameJson(was, now)) continue;
    if (was !== undefined) Object.defineProperty(changedBefore, key, { value: was, enumerable: true });
    if (now !== undefined) Object.defineProperty(changedAfter, key, { value: now, enumerable: true });
  }
  const diff: Record<string, JsonValue> = {};
  if (b !== null) diff['before'] = changedBefore;
  if (a !== null) diff['after'] = changedAfter;
  const redacted: unknown = redactDiff(diff);
  if (!isBoundedJsonObject(redacted)) return TRUNCATED_DIFF;
  return Buffer.byteLength(JSON.stringify(redacted)) <= MAX_DIFF_BYTES ? redacted : TRUNCATED_DIFF;
}

/** A row read attribute by attribute (`row.get(name)`): the only way a model enters an audit entry. Secret attributes are refused. */
export function auditSnapshot(row: { get(key: string): unknown }, attributes: readonly string[]): Record<string, unknown> {
  const snapshot: Record<string, unknown> = {};
  for (const attribute of attributes) {
    if (isSecretKey(attribute)) throw new FoundationError(`audit: ${attribute} looks like a secret and is never audited`);
    Object.defineProperty(snapshot, attribute, { value: row.get(attribute), enumerable: true });
  }
  return snapshot;
}

const MAX_LABEL = 100;
const MAX_OBJECT_ID = 200;

function label(text: string, what: string, max: number): string {
  if (text.trim() === '' || text.length > max) throw new FoundationError(`audit: ${what} must be 1..${max} characters`);
  return text;
}

/** Audit of one request. The pipeline checks after the handler that an audited endpoint recorded at least one entry. */
export class AuditRecorder {
  readonly #endpointId: string;
  readonly #actor: AuditActor;
  readonly #defaultScope: TenantScope<ApiModels> | UserScope<ApiModels> | null;
  #count = 0;

  constructor(endpointId: string, actor: AuditActor, defaultScope: TenantScope<ApiModels> | UserScope<ApiModels> | null) {
    this.#endpointId = endpointId;
    this.#actor = actor;
    this.#defaultScope = defaultScope;
  }

  get count(): number {
    return this.#count;
  }

  /** In the scope of the request (the transaction of the change). */
  async record(entry: AuditEntry): Promise<void> {
    if (this.#defaultScope === null) throw new FoundationError('audit: this route has no scope of its own, use recordIn(scope, entry)');
    await this.recordIn(this.#defaultScope, entry);
  }

  /** In a scope the handler opened itself (public routes). A tenant scope writes audit_log, a user scope account_audit_log. */
  async recordIn(scope: TenantScope<ApiModels> | UserScope<ApiModels>, entry: AuditEntry): Promise<void> {
    const action = label(entry.action ?? this.#endpointId, 'action', MAX_LABEL);
    const objectType = label(entry.objectType, 'objectType', MAX_LABEL);
    const objectId = entry.objectId ?? null;
    if (objectId !== null) label(objectId, 'objectId', MAX_OBJECT_ID);
    const diff = buildDiff(entry.before, entry.after);
    const { models, transaction } = scope;
    if ('orgId' in scope) {
      await models.AuditLog.create(
        {
          orgId: scope.orgId,
          actorType: this.#actor.type,
          actorId: this.#actor.id,
          action,
          objectType,
          objectId,
          envId: entry.envId ?? null,
          diff,
          source: this.#actor.source,
        },
        { transaction },
      );
    } else {
      await models.AccountAuditLog.create({ userId: scope.userId, action, objectType, objectId, diff, source: this.#actor.source }, { transaction });
    }
    this.#count += 1;
  }
}

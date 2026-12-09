// A realtime event of the worker as it is stored in the outbox (kind `realtime`, T-310) and as the API ws relay reads it from
// `dozor.realtime` (apps/api/src/modules/ws/relay.ts parseRelayMessage). The rules here are the API relay's own, so that an event the
// worker stores is never one the API drops: the event must pass the contract (packages/contracts/src/ws WsServerEvent), carry no field
// the contract does not know (the API drops it as unknown_field), belong to the company it is stored for, and fit the 16 KiB of a relay
// message. Every id is lower-cased: the API lower-cases only org_id and env_id of the envelope, the worker must send the ids inside
// `data` in lower case too (README of the ws module). Anything else throws RealtimeEventError (fail closed: nothing is written).
import { WsServerEvent } from '@dozor/contracts/ws';
import { z } from 'zod';

export const REALTIME_KIND = 'realtime';
/** The API relay refuses a body above this (apps/api ws/relay.ts MAX_RELAY_BYTES). */
export const MAX_REALTIME_BYTES = 16 * 1024;

export type RealtimeEventErrorCode = 'invalid' | 'unknown_field' | 'foreign_org' | 'too_large';

/** An event that may not be stored or published. Its message names the reason only, never a value of the event. */
export class RealtimeEventError extends Error {
  override readonly name = 'RealtimeEventError';
  constructor(
    readonly code: RealtimeEventErrorCode,
    /** Issue paths of the contract, never values. */
    readonly paths: readonly string[] = [],
  ) {
    super(`realtime event refused: ${code}${paths.length > 0 ? ` (${paths.join('; ')})` : ''}`);
  }
}

/** The payload of an outbox row of kind `realtime` (SCHEMA_P23 section 3): `{v: 1, event}`. */
export interface RealtimePayload {
  readonly v: 1;
  readonly event: WsServerEvent;
}

/** True when every key of `raw` (at any depth) is also in `known`: the schema of an event strips what it does not know. */
function sameKeys(raw: unknown, known: unknown): boolean {
  if (Array.isArray(raw)) return Array.isArray(known) && raw.length === known.length && raw.every((item, i) => sameKeys(item, known[i]));
  if (typeof raw !== 'object' || raw === null) return true;
  if (typeof known !== 'object' || known === null) return false;
  const kept = known as Record<string, unknown>;
  return Object.keys(raw).every((key) => Object.hasOwn(kept, key) && sameKeys((raw as Record<string, unknown>)[key], kept[key]));
}

const isIdKey = (key: string): boolean => key === 'org_id' || key === 'env_id' || key.endsWith('_id');

/** A copy with every string under a key `*_id` (envelope and data) in lower case; the contract checks afterwards that they are uuids. */
function lowerIds(value: unknown): unknown {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return value;
  const out: Record<string, unknown> = {};
  for (const [key, item] of Object.entries(value)) {
    if (typeof item === 'string' && isIdKey(key)) out[key] = item.toLowerCase();
    else if (key === 'data') out[key] = lowerIds(item);
    else out[key] = item;
  }
  return out;
}

function issuePaths(error: z.ZodError): string[] {
  return error.issues.slice(0, 5).map((issue) => `${issue.path.map(String).join('.') || '(root)'}: ${issue.code}`);
}

/**
 * The event of company `orgId` checked as the API relay checks it, with lower-case ids. Throws RealtimeEventError: `invalid` (not the
 * contract), `unknown_field`, `foreign_org` (another company than `orgId`: it would leak across tenants), `too_large`.
 */
export function realtimeEvent(orgId: string, event: unknown): WsServerEvent {
  const raw = lowerIds(event);
  const parsed = WsServerEvent.safeParse(raw);
  if (!parsed.success) throw new RealtimeEventError('invalid', issuePaths(parsed.error));
  if (!sameKeys(raw, parsed.data)) throw new RealtimeEventError('unknown_field');
  const valid = parsed.data;
  if (valid.org_id !== orgId.toLowerCase()) throw new RealtimeEventError('foreign_org');
  if (Buffer.byteLength(relayBody(valid), 'utf8') > MAX_REALTIME_BYTES) throw new RealtimeEventError('too_large');
  return valid;
}

/** The outbox payload of a checked event (realtimeEvent). */
export function realtimePayload(orgId: string, event: unknown): RealtimePayload {
  return { v: 1, event: realtimeEvent(orgId, event) };
}

// SCHEMA_P23 section 3 writes the payload as `{v:1, event:<WsServerEvent>, env_id?}`: a top-level env_id is tolerated when it says what
// the event says; anything else at the top level is refused.
const StoredPayload = z.strictObject({ v: z.literal(1), event: z.unknown(), env_id: z.string().nullable().optional() });

export type ReadPayload = { readonly ok: true; readonly event: WsServerEvent } | { readonly ok: false; readonly code: RealtimeEventErrorCode };

/** A stored payload read again by the relay (the column is data, not trusted): the event, or why it is not published. */
export function readRealtimePayload(orgId: string, payload: unknown): ReadPayload {
  const stored = StoredPayload.safeParse(payload);
  if (!stored.success) return { ok: false, code: stored.error.issues.some((issue) => issue.code === 'unrecognized_keys') ? 'unknown_field' : 'invalid' };
  let event: WsServerEvent;
  try {
    event = realtimeEvent(orgId, stored.data.event);
  } catch (error) {
    if (error instanceof RealtimeEventError) return { ok: false, code: error.code };
    throw error;
  }
  const envId = stored.data.env_id;
  if (envId !== undefined && (envId === null ? null : envId.toLowerCase()) !== event.env_id) return { ok: false, code: 'invalid' };
  return { ok: true, event };
}

/** The body of the message on `dozor.realtime` (the wire format of the API relay). */
export function relayBody(event: WsServerEvent): string {
  return JSON.stringify({ kind: 'event', event });
}

/** The routing key of an event on `dozor.realtime`: `event.<org_id>` (lower case, as the API relay compares it). */
export function relayRoutingKey(event: WsServerEvent): string {
  return `event.${event.org_id.toLowerCase()}`;
}

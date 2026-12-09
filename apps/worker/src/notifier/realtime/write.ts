// Writing realtime events: an outbox row of kind `realtime` in the CALLER's transaction, so the event exists if and only if the change
// it reports commits (the relay publishes it to `dozor.realtime` after the commit, realtime/relay.ts). README.md says how and where.
import type { WsServerEvent } from '@dozor/contracts/ws';
import type { Logger } from '../../logger.ts';
import { REALTIME_KIND, RealtimeEventError, type RealtimePayload, realtimePayload } from './event.ts';

/** What the writer needs of a scope: the query of a tenant scope of the company (dozor_app, RLS) inside its transaction. */
export type RealtimeQuery = (sql: string, values?: readonly unknown[]) => Promise<unknown>;

/** Rows per INSERT statement at most; more events are written in several statements (still in the caller's transaction). */
export const MAX_REALTIME_PER_INSERT = 100;

function insertSql(count: number): string {
  const tuples = Array.from({ length: count }, (_, i) => `($1, '${REALTIME_KIND}', $${i + 2}::jsonb)`);
  return `INSERT INTO outbox (org_id, kind, payload) VALUES ${tuples.join(', ')}`;
}

function isList(event: WsServerEvent | readonly WsServerEvent[]): event is readonly WsServerEvent[] {
  return Array.isArray(event);
}

async function insert(query: RealtimeQuery, orgId: string, payloads: readonly RealtimePayload[]): Promise<number> {
  for (let i = 0; i < payloads.length; i += MAX_REALTIME_PER_INSERT) {
    const part = payloads.slice(i, i + MAX_REALTIME_PER_INSERT);
    await query(insertSql(part.length), [orgId, ...part.map((payload) => JSON.stringify(payload))]);
  }
  return payloads.length;
}

/**
 * Writes `event` (or several) of company `orgId` as outbox rows of kind `realtime` with the caller's `query`, in the caller's
 * transaction: one statement for up to MAX_REALTIME_PER_INSERT events. Every event is checked first (event.ts realtimeEvent: the WS
 * contract, no unknown field, the company of `orgId`, at most 16 KiB): one that fails throws RealtimeEventError BEFORE any statement,
 * so nothing is written and the caller's transaction is untouched (fail closed). Returns the number of rows written.
 */
export async function writeRealtime(query: RealtimeQuery, orgId: string, event: WsServerEvent | readonly WsServerEvent[]): Promise<number> {
  const events = isList(event) ? event : [event];
  const payloads = events.map((one) => realtimePayload(orgId, one));
  return insert(query, orgId, payloads);
}

/**
 * writeRealtime for a hot path whose change must not depend on a hint for the panel (a stored result, an offline judgement): an event
 * that fails the checks is NOT written and is logged as `realtime.event_refused {code, type}` (never a value of it); the valid ones are
 * written. A failing statement still throws: the transaction is broken then anyway.
 */
export async function writeRealtimeHints(query: RealtimeQuery, orgId: string, events: readonly WsServerEvent[], logger: Logger): Promise<number> {
  const payloads: RealtimePayload[] = [];
  for (const event of events) {
    try {
      payloads.push(realtimePayload(orgId, event));
    } catch (error) {
      if (!(error instanceof RealtimeEventError)) throw error;
      logger.error('realtime.event_refused', error, { code: error.code, type: typeof event.type === 'string' ? event.type.slice(0, 32) : 'unknown' });
    }
  }
  return insert(query, orgId, payloads);
}

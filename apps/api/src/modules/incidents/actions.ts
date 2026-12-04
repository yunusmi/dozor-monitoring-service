// The state changes of a person on one incident, on the row locked by the caller (company KEY SHARE, then incident FOR NO KEY UPDATE,
// escalate.ts). Each is core's decision applied as ONE conditional UPDATE with its events, in the transaction of the request:
// - ack: core `acknowledge` sets status, acked_at, acked_by AND escalate_at = NULL in the same UPDATE, so it cancels every timer of the
//   incident with the status (apps/worker/src/escalation/README.md, "Timers are rows"); the timer of the worker skips a row an ack
//   holds (SKIP LOCKED) and an ack waits for a step in progress (actions.integration.ts).
// - resolve: core `resolve` (reason manual), closed_round_at = the round clock of its check (RoundCursor.lastRoundAt), no recovery
//   message (core: a manual closing sends none).
import { acknowledge, type AckOnResolve, type Incident, resolve, type TransitionResult } from '@dozor/core/incidents';
import { isUuid } from '@dozor/database/client';
import { type Query, writeChange } from './escalate.ts';
import { ms } from './rows.ts';

/**
 * MTTA of an incident resolved by hand straight from "triggered": INTERIM, the value of the incident engine
 * (apps/worker/src/incidents/params.ts ackOnResolve) so both writers agree. A product decision.
 */
export const INTERIM_ACK_ON_RESOLVE: AckOnResolve = 'leave_null';

export type ActionOutcome =
  | { readonly kind: 'changed' }
  | { readonly kind: 'unchanged' }
  | { readonly kind: 'refused' }
  | { readonly kind: 'invalid'; readonly field: string };

async function apply(query: Query, orgId: string, result: TransitionResult, newId: () => string): Promise<ActionOutcome> {
  switch (result.kind) {
    case 'error':
      return result.error.code === 'invalid_input' ? { kind: 'invalid', field: result.error.field ?? 'incident' } : { kind: 'refused' };
    case 'no_change':
      return { kind: 'unchanged' };
    case 'changed':
      // Nothing is sent by an ack or a manual resolve: no outbox row (the escalation timer is cancelled by the same UPDATE).
      await writeChange(query, orgId, { ...result }, newId, false);
      return { kind: 'changed' };
  }
}

/** The ack of a person (also a push or Telegram action). A repeat is unchanged (idempotent); a resolved incident is refused. */
export function applyAck(query: Query, orgId: string, incident: Incident, actorId: string, now: number, newId: () => string): Promise<ActionOutcome> {
  return apply(query, orgId, acknowledge(incident, { at: now, actorId }), newId);
}

/** The round clock of the check of an incident (core ResolveInput.roundAt); null for an agent incident or a check that never ran. */
export async function roundClockOf(query: Query, orgId: string, incident: Incident): Promise<number | null> {
  if (incident.kind !== 'check' || incident.rootCheckId === null || !isUuid(incident.rootCheckId)) return null;
  const rows = await query('SELECT last_round_at FROM round_cursors WHERE org_id = $1 AND check_id = $2 AND env_id = $3', [orgId, incident.rootCheckId, incident.envId]);
  return ms(rows[0]?.['last_round_at']);
}

/** A manual resolve. A repeat is unchanged (idempotent). */
export async function applyResolve(query: Query, orgId: string, incident: Incident, actorId: string, now: number, newId: () => string, ackOnResolve: AckOnResolve = INTERIM_ACK_ON_RESOLVE): Promise<ActionOutcome> {
  const roundAt = incident.status === 'resolved' ? null : await roundClockOf(query, orgId, incident);
  return apply(query, orgId, resolve(incident, { at: now, actorId, reason: 'manual', ackOnResolve, roundAt }), newId);
}

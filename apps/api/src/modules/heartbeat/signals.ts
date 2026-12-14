// What one signal of a job does in the transaction of its request:
//  1. the company row is locked FOR KEY SHARE first (backend.md, Row locks: company, then check: a signal waiting behind a lock of the
//     whole company holds no lock on the check), then the check is read again with a KEY SHARE lock (a deletion waits, a token replaced
//     since the guard is seen) and the token of the path is compared with the stored hash in constant time; anything else is the one
//     `not_found` of the authenticator;
//  2. one row of heartbeat_runs (the time is the database's);
//  3. for a signal that can change the verdict (not /start, which satisfies nothing under the provisional rules of Q-35) the check is
//     due now: the heartbeat sweep of the worker (apps/worker/src/checks/heartbeat) judges it at once and writes the result of the round
//     (and the incident engine of the worker sees it there, T-050/T-191), instead of at the next deadline, up to an interval later.
// The API does not call the incident engine: it lives in the worker, in the transaction of the worker that writes the result. The runs are
// what the sweep reads (an index on (org_id, check_id, event, at)); this module never writes a result.
import { verifyToken } from '@dozor/crypto/tokens';
import { uuidv7 } from '@dozor/database/client';
import type { HEARTBEAT_EVENTS } from '@dozor/database/models/ops';
import type { ApiModels } from '../../app/index.ts';
import type { TenantScope } from '@dozor/database/client';
import { unknownToken } from './authenticator.ts';

export type HeartbeatEvent = (typeof HEARTBEAT_EVENTS)[number];

/** The signals after which the check is evaluated without waiting for its next due time. */
const JUDGED_AT_ONCE: ReadonlySet<HeartbeatEvent> = new Set(['ping', 'finish', 'fail']);

const INSERT_RUN = 'INSERT INTO heartbeat_runs (org_id, id, check_id, event) VALUES ($1, $2, $3, $4)';
// Only a later time moves: a sweep that claimed the row and moved it a lease ahead gets it back now; one due earlier is left alone.
const DUE_NOW = 'UPDATE check_due SET due_at = now() WHERE org_id = $1 AND check_id = $2 AND due_at > now()';

export async function recordSignal(tenant: TenantScope<ApiModels>, checkId: string, token: string, event: HeartbeatEvent, now: number): Promise<void> {
  const { models, transaction, orgId, query } = tenant;
  // The company first (backend.md, Row locks): the insert names it, and a deletion of the company must not meet it halfway.
  await models.Org.findOne({ where: { id: orgId }, attributes: ['id'], transaction, lock: transaction.LOCK.KEY_SHARE });
  const check = await models.Check.findOne({ where: { id: checkId, kind: 'heartbeat' }, attributes: ['id', 'heartbeatTokenHash'], transaction, lock: transaction.LOCK.KEY_SHARE });
  if (check === null || !verifyToken(token, 'heartbeat', check.heartbeatTokenHash)) throw unknownToken();
  await query(INSERT_RUN, [orgId, uuidv7(now), check.id, event]);
  if (JUDGED_AT_ONCE.has(event)) await query(DUE_NOW, [orgId, check.id]);
}

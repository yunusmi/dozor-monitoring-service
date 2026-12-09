// The realtime events of a stored result (T-287): `check.result` for every result stored, and `service.state` when the incident engine
// changed an incident in the same transaction. They are outbox rows of kind `realtime` written with the result, in its transaction
// (notifier/realtime/write.ts), so the panel hears of a result if and only if it is stored.
//
// Volume: one check.result row per stored result (10 000 checks at 60 s from 3 locations: 500 rows/s, about 0.3 KB each), one INSERT
// statement per result. service.state costs one more statement, only when the engine opened, changed or closed an incident (rare).
// The state follows the API's rule (apps/api services/overview.ts stateOf), in the environment of the result: the worst open incident of
// the service (critical, warning), else `ok` with a result with data in the last 24 hours, else `no_data`.
import type { WsServerEvent } from '@dozor/contracts/ws';
import type { Row } from '@dozor/database/client';
import type { NewResult } from '@dozor/database/models/ops';
import type { Logger } from '../logger.ts';
import { writeRealtimeHints } from '../notifier/realtime/write.ts';

type Query = (sql: string, values?: readonly unknown[]) => Promise<Row[]>;

/** An instant as the contract's timestamp; an invalid one gives a text the contract refuses (the event is then logged and dropped). */
function iso(ms: number): string {
  return Number.isFinite(ms) && Math.abs(ms) <= 8.64e15 ? new Date(ms).toISOString() : 'invalid';
}

/** The check.result event of a stored row. `kind` is left out (optional in the contract): the row stays small, the panel refetches. */
export function checkResultEvent(orgId: string, row: NewResult): WsServerEvent {
  return {
    type: 'check.result',
    org_id: orgId,
    env_id: row.envId,
    at: iso(row.time.getTime()),
    data: { check_id: row.checkId, location: row.location, ok: row.outcome === 'ok', latency_ms: row.latencyMs, status: row.status },
  };
}

/**
 * $1 org, $2 environment, $3 service, $4 whether the result just stored has data (then the 24 hours need no look). The incidents are
 * read in the writer's transaction, after the engine: what it opened or closed is seen.
 */
export const SERVICE_STATE_SQL = `SELECT
    (SELECT max(CASE severity WHEN 'critical' THEN 2 ELSE 1 END) FROM incidents
      WHERE org_id = $1 AND env_id = $2 AND root_service_id = $3 AND status <> 'resolved') AS worst,
    ($4::boolean OR EXISTS (SELECT 1 FROM check_results_of_org r JOIN checks c ON c.org_id = $1 AND c.id = r.check_id
      WHERE c.service_id = $3 AND r.env_id = $2 AND r.outcome <> 'no_data' AND r.time >= now() - interval '24 hours')) AS recent`;

export type ServiceStateValue = 'ok' | 'warning' | 'critical' | 'no_data';

/** The state from the row of SERVICE_STATE_SQL; a value of another type throws (never a guessed state). */
export function serviceStateOf(row: Readonly<Record<string, unknown>> | undefined): ServiceStateValue {
  if (row === undefined) throw new RangeError('the service state query returned no row');
  const worst = row['worst'];
  const recent = row['recent'];
  if (typeof recent !== 'boolean') throw new RangeError('service state: recent is not a boolean');
  if (worst === null || worst === undefined) return recent ? 'ok' : 'no_data';
  const level = typeof worst === 'string' ? Number(worst) : worst;
  if (level === 2) return 'critical';
  if (level === 1) return 'warning';
  throw new RangeError('service state: unknown severity level');
}

export interface ResultEvents {
  readonly orgId: string;
  readonly row: NewResult;
  /** The service of the check, null when it is not known (no service.state then). */
  readonly serviceId: string | null;
  /** The engine opened, changed or closed an incident in this transaction: the state of the service may have changed. */
  readonly incidentsChanged: boolean;
  /** The time of the engine's decision (core `at`), the time of the incidents it stored. */
  readonly decidedAt: number;
}

/** True when an engine report says that an incident was opened, changed or closed. */
export function incidentsChanged(report: { readonly opened: number; readonly changed: number; readonly closed: number } | undefined): boolean {
  return report !== undefined && report.opened + report.changed + report.closed > 0;
}

/**
 * Writes the events of one stored result in the writer's transaction: one statement, two when the state is read. An event that fails
 * the contract is logged and not written (writeRealtimeHints): a hint for the panel never costs a stored result.
 */
export async function writeResultEvents(query: Query, logger: Logger, input: ResultEvents): Promise<number> {
  const events: WsServerEvent[] = [checkResultEvent(input.orgId, input.row)];
  if (input.incidentsChanged && input.serviceId !== null) {
    const [row] = await query(SERVICE_STATE_SQL, [input.orgId, input.row.envId, input.serviceId, input.row.outcome !== 'no_data']);
    let state: ServiceStateValue | null = null;
    try {
      state = serviceStateOf(row);
    } catch (error) {
      // An answer of an unexpected shape costs the hint, never the stored result.
      logger.error('realtime.service_state_unreadable', error, { checkId: input.row.checkId, envId: input.row.envId });
    }
    if (state !== null) {
      events.push({
        type: 'service.state',
        org_id: input.orgId,
        env_id: input.row.envId,
        at: iso(input.decidedAt),
        data: { service_id: input.serviceId, state },
      });
    }
  }
  return writeRealtimeHints(query, input.orgId, events, logger);
}

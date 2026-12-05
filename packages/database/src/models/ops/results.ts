import { type CreationOptional, type InferAttributes, type InferCreationAttributes, Model, type Sequelize } from 'sequelize';
import type { Query } from '../../client/area.ts';
import { filled, id, integerOrNull, json, type JsonObject, jsonOrNull, requiredFlag, text, textOrNull, time, timeOrNull, uuid, uuidPk } from './columns.ts';
import type { HEARTBEAT_EVENTS, ROUND_VERDICTS, RUN_OUTCOMES } from './values.ts';

export function defineCheckDue(sequelize: Sequelize) {
  /** When a check runs next; the scheduler (dozor_system) claims rows with FOR UPDATE SKIP LOCKED and moves due_at only. */
  class CheckDue extends Model<InferAttributes<CheckDue>, InferCreationAttributes<CheckDue>> {
    declare orgId: string;
    declare checkId: string;
    declare dueAt: Date;
  }
  CheckDue.init(
    { orgId: uuidPk('org_id'), checkId: uuidPk('check_id'), dueAt: time('due_at') },
    { sequelize, tableName: 'check_due' },
  );
  return CheckDue;
}

export function defineCheckRound(sequelize: Sequelize) {
  /** core/incidents Round: `at` identifies the round of a check in an environment; verdict is null until it is decided. */
  class CheckRound extends Model<InferAttributes<CheckRound>, InferCreationAttributes<CheckRound>> {
    declare orgId: string;
    declare checkId: string;
    declare envId: string;
    declare at: Date;
    declare deadlineAt: Date;
    declare expected: readonly JsonObject[];
    declare verdict: CreationOptional<(typeof ROUND_VERDICTS)[number] | null>;
    /** The engine could not judge the round (T-220); the next round pages the admins only when this is false. */
    declare invalid: CreationOptional<boolean>;
  }
  CheckRound.init(
    {
      orgId: uuidPk('org_id'),
      checkId: uuidPk('check_id'),
      envId: uuidPk('env_id'),
      at: { ...time('at'), primaryKey: true },
      deadlineAt: time('deadline_at'),
      expected: json('expected'),
      verdict: textOrNull('verdict'),
      invalid: { ...requiredFlag('invalid'), defaultValue: false },
    },
    { sequelize, tableName: 'check_rounds' },
  );
  return CheckRound;
}

export function defineRoundCursor(sequelize: Sequelize) {
  /** core/incidents RoundCursor.lastRoundAt, moved by compare-and-set in the transaction that stores the verdict. */
  class RoundCursor extends Model<InferAttributes<RoundCursor>, InferCreationAttributes<RoundCursor>> {
    declare orgId: string;
    declare checkId: string;
    declare envId: string;
    declare lastRoundAt: Date;
  }
  RoundCursor.init(
    { orgId: uuidPk('org_id'), checkId: uuidPk('check_id'), envId: uuidPk('env_id'), lastRoundAt: time('last_round_at') },
    { sequelize, tableName: 'round_cursors' },
  );
  return RoundCursor;
}

export function defineHeartbeatRun(sequelize: Sequelize) {
  class HeartbeatRun extends Model<InferAttributes<HeartbeatRun>, InferCreationAttributes<HeartbeatRun>> {
    declare orgId: string;
    declare id: CreationOptional<string>;
    declare checkId: string;
    declare event: (typeof HEARTBEAT_EVENTS)[number];
    declare at: CreationOptional<Date>;
  }
  HeartbeatRun.init(
    { orgId: uuid('org_id'), id: id(), checkId: uuid('check_id'), event: text('event'), at: filled('at') },
    { sequelize, tableName: 'heartbeat_runs' },
  );
  return HeartbeatRun;
}

export function defineCheckResult(sequelize: Sequelize) {
  /**
   * The hypertable (Q-49 a). dozor_app has no right on it: this model exists for the comparison with the catalog and for the owner. The app
   * writes with `insertResults` and reads the views `check_results_of_org`, `check_results_1m_of_org`, `check_results_1h_of_org` and
   * `uptime_daily_of_org`.
   */
  class CheckResult extends Model<InferAttributes<CheckResult>, InferCreationAttributes<CheckResult>> {
    declare time: Date;
    declare orgId: string;
    declare checkId: string;
    declare envId: string;
    declare location: string;
    declare roundAt: CreationOptional<Date | null>;
    declare outcome: (typeof RUN_OUTCOMES)[number];
    declare latencyMs: CreationOptional<number | null>;
    declare status: CreationOptional<number | null>;
    declare error: CreationOptional<string | null>;
    declare payload: CreationOptional<JsonObject | null>;
  }
  CheckResult.init(
    {
      time: { ...time('time'), primaryKey: true },
      orgId: uuid('org_id'),
      checkId: uuid('check_id'),
      envId: uuid('env_id'),
      location: text('location'),
      roundAt: timeOrNull('round_at'),
      outcome: text('outcome'),
      latencyMs: integerOrNull('latency_ms'),
      status: integerOrNull('status'),
      error: textOrNull('error'),
      payload: jsonOrNull('payload'),
    },
    { sequelize, tableName: 'check_results' },
  );
  return CheckResult;
}

// ---- writing results -------------------------------------------------------------------------------------------------------------

/** The most results one statement writes: a bulk insert is bounded, a larger batch is the caller's loop (10 parameters per row). */
export const MAX_RESULTS_PER_INSERT = 500;

export interface NewResult {
  readonly time: Date;
  readonly checkId: string;
  readonly envId: string;
  readonly location: string;
  readonly roundAt: Date | null;
  readonly outcome: (typeof RUN_OUTCOMES)[number];
  readonly latencyMs: number | null;
  readonly status: number | null;
  readonly error: string | null;
  readonly payload: JsonObject | null;
}

const RESULT_COLUMNS = ['time', 'org_id', 'check_id', 'env_id', 'location', 'round_at', 'outcome', 'latency_ms', 'status', 'error', 'payload'];

/** One INSERT into the view of the company: the view refuses a row of another company (WITH CHECK OPTION). */
export function resultsInsert(orgId: string, rows: readonly NewResult[]): { readonly sql: string; readonly values: unknown[] } {
  if (rows.length === 0) throw new RangeError('no results to write');
  if (rows.length > MAX_RESULTS_PER_INSERT) throw new RangeError(`at most ${MAX_RESULTS_PER_INSERT} results per statement`);
  const values: unknown[] = [];
  const tuples = rows.map((row) => {
    const own = [row.time, orgId, row.checkId, row.envId, row.location, row.roundAt, row.outcome, row.latencyMs, row.status, row.error];
    values.push(...own, row.payload === null ? null : JSON.stringify(row.payload));
    const base = values.length - RESULT_COLUMNS.length;
    return `(${RESULT_COLUMNS.map((_, i) => `$${base + i + 1}`).join(', ')})`;
  });
  return { sql: `INSERT INTO check_results_of_org (${RESULT_COLUMNS.join(', ')}) VALUES ${tuples.join(', ')}`, values };
}

/** Writes at most MAX_RESULTS_PER_INSERT results with the query of a tenant scope (`db.tenant(orgId, ({ query }) => ...)`). */
export async function insertResults(query: Query, orgId: string, rows: readonly NewResult[]): Promise<void> {
  const { sql, values } = resultsInsert(orgId, rows);
  await query(sql, values);
}

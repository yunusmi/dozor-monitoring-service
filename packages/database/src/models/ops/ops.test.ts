// Unit tests of the ops area (T-023): closed lists against core and contracts, the bounded insert of results, the rows handed to core, and
// the SQL filter against the metadata of Timescale (Q-49 owner decision, 2026-12-02).
import type { EscalationWait, EventType, IncidentKind, IncidentStatus } from '@dozor/core/incidents';
import type { RoundVerdict, RunOutcome } from '@dozor/core/incidents';
import type { OutboxStatus } from '@dozor/core/notify';
import { type LayerKind, MAX_SNAPSHOT_JSON_BYTES, readSnapshot, snapshotBytes, type SwapStatus } from '@dozor/core/oncall';
import * as common from '@dozor/contracts/common';
import { DEPLOY_SOURCES as CONTRACT_DEPLOY_SOURCES } from '@dozor/contracts/deploys';
import { INCIDENT_EVENT_TYPES, POSTMORTEM_STATUSES as CONTRACT_POSTMORTEM } from '@dozor/contracts/incidents';
import { DEVICE_PLATFORMS as CONTRACT_PLATFORMS, PERSONAL_CHANNELS as CONTRACT_PERSONAL } from '@dozor/contracts/me';
import { LAYER_KINDS as CONTRACT_LAYERS, SWAP_STATUSES as CONTRACT_SWAPS } from '@dozor/contracts/oncall';
import { SUBSCRIBER_TYPES as CONTRACT_SUBSCRIBERS } from '@dozor/contracts/public';
import { PUSH_ACTIONS as CONTRACT_PUSH } from '@dozor/contracts/push';
import { Sequelize } from 'sequelize';
import { describe, expect, it } from 'vitest';
import { EXTENSION_FUNCTIONS } from '../../client/extension-functions.ts';
import { statementProblem } from '../../client/sql-guard.ts';
import { access, RESULT_VIEWS } from './access.ts';
import { adminsSnapshot, policySnapshot } from './area.ts';
import { defineOpsModels } from './index.ts';
import { toCoreOutboxMessage } from './notifications.ts';
import { toCoreOverride, toCoreSwap } from './oncall.ts';
import { MAX_RESULTS_PER_INSERT, type NewResult, resultsInsert } from './results.ts';
import { TIMESCALE_PUBLIC_READ } from './timescale-public.ts';
import * as values from './values.ts';

/** Every member of the union is in the list and the list has nothing else: a compile error otherwise. */
const exactly =
  <T extends string>() =>
  <L extends readonly T[]>(list: L & ([T] extends [L[number]] ? unknown : never)): L =>
    list;

describe('closed lists', () => {
  it('are the unions of core', () => {
    expect(exactly<IncidentKind>()(values.INCIDENT_KINDS)).toHaveLength(2);
    expect(exactly<IncidentStatus>()(values.INCIDENT_STATUSES)).toHaveLength(3);
    expect(exactly<EscalationWait>()(values.ESCALATION_WAITS)).toHaveLength(5);
    expect(exactly<EventType>()(values.EVENT_TYPES)).toHaveLength(8);
    expect(exactly<RoundVerdict>()(values.ROUND_VERDICTS)).toHaveLength(4);
    expect(exactly<RunOutcome>()(values.RUN_OUTCOMES)).toHaveLength(3);
    expect(exactly<OutboxStatus>()(values.OUTBOX_STATUSES)).toHaveLength(4);
    expect(exactly<LayerKind>()(values.LAYER_KINDS)).toHaveLength(2);
    expect(exactly<SwapStatus>()(values.SWAP_STATUSES)).toHaveLength(5);
  });

  it.each([
    ['incident statuses', values.INCIDENT_STATUSES, common.INCIDENT_STATUSES],
    ['event types', values.EVENT_TYPES, INCIDENT_EVENT_TYPES],
    ['postmortem statuses', values.POSTMORTEM_STATUSES, CONTRACT_POSTMORTEM],
    ['notification events', values.NOTIFY_EVENTS, common.NOTIFICATION_EVENTS],
    ['channel types', values.CHANNEL_TYPES, common.CHANNEL_TYPES],
    ['status update states', values.STATUS_UPDATE_STATES, common.STATUS_UPDATE_STATES],
    ['subscriber types', values.SUBSCRIBER_TYPES, CONTRACT_SUBSCRIBERS],
    ['deploy sources', values.DEPLOY_SOURCES, CONTRACT_DEPLOY_SOURCES],
    ['push actions', values.PUSH_ACTIONS, CONTRACT_PUSH],
    ['device platforms', values.DEVICE_PLATFORMS, CONTRACT_PLATFORMS],
    ['personal channels', values.PERSONAL_CHANNELS, CONTRACT_PERSONAL],
    ['layer kinds', values.LAYER_KINDS, CONTRACT_LAYERS],
  ])('%s are those of the contracts', (_name, ours, theirs) => {
    expect([...ours].sort()).toEqual([...theirs].sort());
  });

  it('the swap statuses of the contract are a part of those of core', () => {
    expect(values.SWAP_STATUSES).toEqual(expect.arrayContaining([...CONTRACT_SWAPS]));
  });
});

const result = (n: number): NewResult => ({
  time: new Date(Date.UTC(2026, 0, 1, 0, 0, n)),
  checkId: '0190a000-0000-7000-8000-000000000001',
  envId: '0190a000-0000-7000-8000-000000000002',
  location: 'fra',
  roundAt: null,
  outcome: 'ok',
  latencyMs: n,
  status: 200,
  error: null,
  payload: n === 0 ? null : { n },
});

describe('a bulk insert of results', () => {
  it('writes one statement into the view of the company, with the company of the scope in every row', () => {
    const { sql, values: params } = resultsInsert('0190a000-0000-7000-8000-00000000000a', [result(0), result(1)]);
    expect(sql).toMatch(/^INSERT INTO check_results_of_org \(time, org_id, check_id, env_id, location, round_at, outcome, latency_ms, status, error, payload\) VALUES/);
    expect(sql).toContain('($12, $13, $14, $15, $16, $17, $18, $19, $20, $21, $22)');
    expect(params).toHaveLength(22);
    expect(params[1]).toBe('0190a000-0000-7000-8000-00000000000a');
    expect(params[12]).toBe('0190a000-0000-7000-8000-00000000000a');
    expect(params[10]).toBeNull();
    expect(params[21]).toBe('{"n":1}');
    expect(statementProblem(sql)).toBeNull();
  });

  it('is bounded: nothing and more than the maximum are refused', () => {
    expect(() => resultsInsert('x', [])).toThrow(RangeError);
    expect(resultsInsert('x', Array.from({ length: MAX_RESULTS_PER_INSERT }, (_, i) => result(i))).values).toHaveLength(MAX_RESULTS_PER_INSERT * 11);
    expect(() => resultsInsert('x', Array.from({ length: MAX_RESULTS_PER_INSERT + 1 }, (_, i) => result(i)))).toThrow(/at most 500/);
    // 11 parameters a row stay far below the 65535 of the protocol.
    expect(MAX_RESULTS_PER_INSERT * 11).toBeLessThan(65_535);
  });
});

describe('rows for core', () => {
  const at = (iso: string): Date => new Date(iso);

  it('the policy copies of the fixture are what core/oncall readSnapshot accepts, within the bound of the column (Q-56 A)', () => {
    const copies = [
      policySnapshot('0190a0b1-7c2d-7e3f-8a4b-5c6d7e8f9a0b', [{ type: 'schedule', scheduleId: '0190a0b1-7c2d-7e3f-8a4b-5c6d7e8f9a0c', layer: 'primary' }], 5),
      adminsSnapshot(['0190a0b1-7c2d-7e3f-8a4b-5c6d7e8f9a0d', '0190a0b1-7c2d-7e3f-8a4b-5c6d7e8f9a0e']),
    ];
    for (const copy of copies) {
      expect(readSnapshot(JSON.parse(JSON.stringify(copy)))).toEqual(copy);
      expect(snapshotBytes(copy)).toBeLessThanOrEqual(MAX_SNAPSHOT_JSON_BYTES);
    }
    // The column takes 65536 bytes of jsonb text, the bound of core.
    expect(MAX_SNAPSHOT_JSON_BYTES).toBe(65_536);
    expect(() => readSnapshot({})).toThrow();
  });

  it('an override reaches core/oncall with integer epoch milliseconds, without a creator who left', () => {
    const row = { id: 'o1', kind: 'swap' as const, createdAt: at('2026-01-01T00:00:00.123Z'), userId: 'u1', startsAt: at('2026-01-02T00:00:00Z'), endsAt: at('2026-01-03T00:00:00Z') };
    expect(toCoreOverride({ ...row, createdBy: 'u2' })).toEqual({
      id: 'o1',
      kind: 'swap',
      createdAt: 1767225600123,
      userId: 'u1',
      startsAt: 1767312000000,
      endsAt: 1767398400000,
      createdBy: 'u2',
    });
    expect(toCoreOverride({ ...row, createdBy: null })).not.toHaveProperty('createdBy');
    for (const value of Object.values(toCoreOverride({ ...row, createdBy: null }))) {
      if (typeof value === 'number') expect(Number.isSafeInteger(value)).toBe(true);
    }
  });

  it('an invalid time is refused, never handed on as NaN', () => {
    const row = { id: 'o1', kind: 'manual' as const, createdAt: at('x'), userId: 'u1', startsAt: at('2026-01-02T00:00:00Z'), endsAt: at('2026-01-03T00:00:00Z'), createdBy: null };
    expect(() => toCoreOverride(row)).toThrow(/createdAt/);
  });

  it('a swap request keeps decidedAt only when there is one', () => {
    const row = {
      id: 's1',
      scheduleId: 'sc',
      fromUserId: 'u1',
      toUserId: 'u2',
      startsAt: at('2026-01-02T00:00:00Z'),
      endsAt: at('2026-01-03T00:00:00Z'),
      createdAt: at('2026-01-01T00:00:00Z'),
      status: 'pending' as const,
      decidedAt: null,
    };
    expect(toCoreSwap(row)).not.toHaveProperty('decidedAt');
    expect(toCoreSwap({ ...row, status: 'accepted', decidedAt: at('2026-01-01T10:00:00Z') }).decidedAt).toBe(1767261600000);
  });

  it('an outbox row reaches core/notify with milliseconds and the bigint delay as a number', () => {
    expect(
      toCoreOutboxMessage({
        status: 'pending',
        attempts: 1,
        createdAt: at('2026-01-01T00:00:00Z'),
        dueAt: null,
        nextRetryAt: at('2026-01-01T00:00:30Z'),
        lastAttemptAt: at('2026-01-01T00:00:00Z'),
        retryDelayMs: '30000',
      }),
    ).toEqual({ status: 'pending', attempts: 1, createdAtMs: 1767225600000, dueAtMs: null, nextRetryAtMs: 1767225630000, lastAttemptAtMs: 1767225600000, retryDelayMs: 30000 });
  });
});

describe('who was paged (T-380, migration 0004-16)', () => {
  it('the app reads and inserts ids and a time, never changes or deletes a page; the system has no right; one company per row', () => {
    expect(access.tables['incident_pages']).toEqual({
      policies: { tenant: { command: 'ALL', settings: ['app.org_id'] } },
      app: { select: 'all', insert: ['org_id', 'message_id', 'user_id', 'incident_id', 'at'] },
      system: {},
    });
  });

  it('the model keys a page by company, message and person', () => {
    const models = defineOpsModels(new Sequelize('postgres://nobody@127.0.0.1:1/none', { logging: false, define: { timestamps: false, freezeTableName: true } }));
    expect(models.IncidentPage.getTableName()).toBe('incident_pages');
    expect([...models.IncidentPage.primaryKeyAttributes].sort()).toEqual(['messageId', 'orgId', 'userId']);
    expect(Object.keys(models.IncidentPage.getAttributes()).sort()).toEqual(['at', 'incidentId', 'messageId', 'orgId', 'userId']);
  });

  it('the statement the fan-out writes it with passes the SQL filter', () => {
    expect(
      statementProblem(
        `INSERT INTO incident_pages (org_id, message_id, user_id, incident_id, at)
         SELECT $1, $2::bigint, unnest($4::uuid[]), $3, unnest($5::timestamptz[])
         ON CONFLICT (org_id, message_id, user_id) DO NOTHING
         RETURNING user_id`,
      ),
    ).toBeNull();
  });
});

describe('the last account owns a Telegram id (T-371, migration 0004-18)', () => {
  it('a claim is a row of the caller: read, inserted and deleted, never changed; the system has no right', () => {
    expect(access.tables['telegram_claims']).toEqual({
      policies: { self: { command: 'ALL', settings: ['app.user_id'] } },
      app: { select: 'all', insert: ['user_id', 'telegram_id'], delete: true },
      system: {},
    });
  });

  it('user_contacts gains a read and a delete by claim, by the account only; the grants stay those of 0002-04', () => {
    const contacts = access.tables['user_contacts'];
    expect(contacts?.policies).toEqual({
      self: { command: 'ALL', settings: ['app.user_id'] },
      member_read: { command: 'SELECT', settings: ['app.org_id'] },
      claim_read: { command: 'SELECT', settings: ['app.user_id'] },
      claim_delete: { command: 'DELETE', settings: ['app.user_id'] },
    });
    expect(contacts?.app).toEqual({ select: 'all', insert: ['user_id', 'id', 'type', 'value', 'verified_at'], update: ['value', 'verified_at'], delete: true });
  });

  it('the model keys a claim by the Telegram id alone', () => {
    const models = defineOpsModels(new Sequelize('postgres://nobody@127.0.0.1:1/none', { logging: false, define: { timestamps: false, freezeTableName: true } }));
    expect(models.TelegramClaim.getTableName()).toBe('telegram_claims');
    expect([...models.TelegramClaim.primaryKeyAttributes]).toEqual(['telegramId']);
    expect(Object.keys(models.TelegramClaim.getAttributes()).sort()).toEqual(['telegramId', 'userId']);
  });
});

describe('the results (Q-49 a)', () => {
  it('the hypertable is declared without RLS and without any right, the views are the only way of the app', () => {
    expect(access.withoutRls['check_results']).toBeDefined();
    expect(access.tables['check_results']).toEqual({ policies: {}, app: {}, system: {} });
    for (const view of Object.keys(RESULT_VIEWS)) expect(access.views?.[view]?.app.select).toBe('all');
    for (const aggregate of Object.values(RESULT_VIEWS)) {
      if (aggregate === 'check_results') continue;
      expect(access.views?.[aggregate]).toEqual({ app: {}, system: {} });
    }
    expect(access.otherGrants).toEqual([]);
  });
});

describe('the SQL filter and the metadata of Timescale (Q-49, owner 2026-12-02)', () => {
  // Executable by PUBLIC, hence by dozor_app: what a statement of the product may still call unqualified. Aggregates of time series, and
  // to_timestamp, whose unqualified name is the function of Postgres (the one of _timescaledb_functions is refused by its schema, below).
  const ALLOWED = ['time_bucket', 'first', 'last', 'histogram', 'to_timestamp'];
  // citext adds overloads of functions of Postgres (max, min, replace, ...) for its type: harmless, left out here.
  const names = [...new Set(EXTENSION_FUNCTIONS.filter((signature) => !signature.includes('citext')).map((signature) => /^(\w+)\.(\w+)\(/.exec(signature)).flatMap((m) => (m === null ? [] : [[m[1] ?? '', m[2] ?? '']])))];

  it('knows the functions of the extensions', () => {
    expect(names.length).toBeGreaterThan(200);
  });

  it.each(['approximate_row_count', 'hypertable_size', 'hypertable_detailed_size', 'hypertable_approximate_size', 'hypertable_index_size', 'chunks_detailed_size', 'show_chunks', 'hypertable_compression_stats', 'chunk_compression_stats', 'get_telemetry_report', 'time_bucket_gapfill'])(
    '%s is refused',
    (name) => {
      expect(statementProblem(`SELECT * FROM ${name}('public.check_results')`)).toBe('function');
      expect(statementProblem(`SELECT ${name}('public.check_results')`)).toBe('function');
    },
  );

  it('every function of an extension is refused, except the listed aggregates, also qualified', () => {
    const passing = names.filter(([, name]) => statementProblem(`SELECT ${name}(1)`) === null).map(([, name]) => name);
    expect(passing).toContain('time_bucket');
    for (const name of passing) expect(ALLOWED).toContain(name);
    for (const [schema, name] of names) {
      if (schema !== 'public') expect(statementProblem(`SELECT ${schema}.${name}(1)`), `${schema}.${name}`).not.toBeNull();
    }
  });

  it.each(TIMESCALE_PUBLIC_READ)('the readable catalog relation %s is refused by name', (relation) => {
    expect(statementProblem(`SELECT * FROM ${relation}`)).toBe('name');
  });

  it.each(['_timescaledb_internal._hyper_1_1_chunk', '_timescaledb_internal._materialized_hypertable_2', '_timescaledb_internal.compress_hyper_3_4_chunk', '_timescaledb_internal._partial_view_5', '_timescaledb_functions.cagg_watermark(1)', 'timescaledb_information.jobs', '"_timescaledb_internal"._hyper_1_1_chunk'])(
    'the name %s is refused',
    (name) => {
      expect(statementProblem(`SELECT * FROM ${name}`)).not.toBeNull();
    },
  );
});

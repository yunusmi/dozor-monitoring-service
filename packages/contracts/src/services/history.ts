// GET /services/{id}/history: the History tab of a service (S3, K6, T-342). A heat map of days with the uptime of the window, and one
// timeline of what happened to the service: its incidents, deploys, maintenance windows and changes of its checks, newest first, in
// keyset pages. Exported by services/index.ts.
import { z } from 'zod';
import {
  CheckKind,
  IncidentStatus,
  LIMITS,
  MAX_CURSOR_LENGTH,
  MAX_PAGE_LIMIT,
  NONE,
  Severity,
  Timestamp,
  USER,
  Uuid,
  defineEndpoint,
  list,
  pageQueryShape,
  text,
} from '../common/index.ts';
import { DayState } from './overview.ts';

/** Without `from` the window starts this many UTC days before the day of `to` (that day included): the 91 cells of K6. */
export const HISTORY_DEFAULT_DAYS = 91;
/** The longest window of one request: daily aggregates are kept 400 days (T-023), a longer window reads nothing more. */
export const MAX_HISTORY_SPAN_DAYS = 400;
/** Day cells of the longest window (it may start and end inside a day). */
export const MAX_HISTORY_DAYS = MAX_HISTORY_SPAN_DAYS + 1;

export const HISTORY_KINDS = ['incident', 'deploy', 'maintenance', 'check_change'] as const;
export const HistoryKind = z.enum(HISTORY_KINDS);
export type HistoryKind = z.infer<typeof HistoryKind>;

export const ServiceHistoryParams = z.strictObject({ id: Uuid });
/**
 * `from`/`to`: the window `[from, to)`; `to` defaults to now. A cursor keeps the window it was read in, so a default window does not
 * slide between pages; `from`/`to` sent with a cursor win. `env` narrows the answer to one environment of the service in view.
 */
export const ServiceHistoryQuery = z.strictObject({ ...pageQueryShape, env: Uuid.optional(), from: Timestamp.optional(), to: Timestamp.optional() });

export const HistoryDay = z.object({
  /** UTC day, `YYYY-MM-DD`. */
  date: z.string().length(10).regex(/^\d{4}-\d{2}-\d{2}$/),
  state: DayState,
  /** Percent of good results that day, cut (not rounded) to 2 decimals; null without a judged result. */
  uptime: z.number().min(0).max(100).nullable(),
  /** The day is still running. */
  partial: z.boolean(),
});

const ItemBase = { id: Uuid, at: Timestamp } as const;

/** `at`: when it started; `ended_at`: null while it is open. */
export const HistoryIncident = z.object({
  ...ItemBase,
  kind: z.literal('incident'),
  env_id: Uuid,
  number: z.int().min(1),
  title: text(300, 1),
  severity: Severity,
  status: IncidentStatus,
  ended_at: Timestamp.nullable(),
});
export const HistoryDeploy = z.object({
  ...ItemBase,
  kind: z.literal('deploy'),
  env_id: Uuid,
  version: text(100, 1),
  deployed_by: text(200, 1),
  source: z.enum(['ci', 'manual']),
});
/** A maintenance window of the service; windows belong to no environment. `at`: its start. */
export const HistoryMaintenance = z.object({
  ...ItemBase,
  kind: z.literal('maintenance'),
  env_id: z.null(),
  title: text(200, 1),
  ended_at: Timestamp,
});
export const CHECK_CHANGES = ['created', 'updated', 'deleted'] as const;
/**
 * A check of the service was created, changed or deleted (from the audit log; `id` is the entry). `fields`: the settings an update
 * changed (names only, never values). `check_kind` and `name` are null when the entry no longer tells them.
 */
export const HistoryCheckChange = z.object({
  ...ItemBase,
  kind: z.literal('check_change'),
  env_id: z.null(),
  check_id: Uuid,
  change: z.enum(CHECK_CHANGES),
  check_kind: CheckKind.nullable(),
  name: text(200).nullable(),
  fields: list(text(64, 1), 50),
  actor_type: z.enum(['user', 'token', 'system']),
});
export const HistoryItem = z.discriminatedUnion('kind', [HistoryIncident, HistoryDeploy, HistoryMaintenance, HistoryCheckChange]);

export const ServiceHistory = z.object({
  service_id: Uuid,
  /** The environments the answer is about (those of the service in view, or the one asked). */
  env_ids: list(Uuid, LIMITS.environments),
  from: Timestamp,
  to: Timestamp,
  /** Percent of good results over the days of the window (whole days), cut to 2 decimals; null without results. */
  uptime: z.number().min(0).max(100).nullable(),
  /** Every UTC day the window touches, oldest first. The same on every page. */
  days: list(HistoryDay, MAX_HISTORY_DAYS),
  /** Newest first. A page may hold fewer than `limit` items while `next_cursor` is set: follow it. */
  items: list(HistoryItem, MAX_PAGE_LIMIT),
  next_cursor: text(MAX_CURSOR_LENGTH, 1).nullable(),
});

/** History of a service: heat map, incidents, deploys, maintenance and check changes */
export const servicesHistory = defineEndpoint({
  ...NONE,
  id: 'services.history',
  action: 'services.view',
  method: 'GET',
  path: '/api/v1/services/{id}/history',
  auth: USER,
  params: ServiceHistoryParams,
  query: ServiceHistoryQuery,
  response: ServiceHistory,
  summary: 'History of a service: heat map, incidents, deploys, maintenance and check changes',
});

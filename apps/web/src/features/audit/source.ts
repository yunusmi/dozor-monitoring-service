import { toClient } from '@dozor/contracts/common';
import { orgsAudit, orgsMembersList } from '@dozor/contracts/orgs';
import type { useApi } from '../../app/public';

/**
 * Screen X3 "Журнал действий" reads the audit log through this interface. The HTTP source is typed by the `orgs` schemas of
 * packages/contracts (read tolerantly: `toClient` keeps a value a newer server added as a plain string). The fake source of fake.ts
 * serves tests and the demo mode.
 *
 * What the contract has:
 *   GET /orgs/{org}/audit?cursor&limit&actor&object&env&from&to&format   admin   -> {items: AuditEntry[], next_cursor}; format=csv -> text/csv
 *   GET /orgs/{org}/members                                               any member (names of the actors)
 *
 * CONTRACT GAPS (ASSUMED, packages/contracts is not edited here):
 *   1. `AuditEntry.source` in the contract is web | ios | android | api. Q-62 (answer of 2026-12-03, item 5) says web | api | telegram | push | system.
 *      The screen shows both sets by name and any other value as plain text; when the contract follows Q-62 nothing here changes.
 *   2. Actors (Q-62 item 4): the contract has no flag or pseudonym for a deleted user. An actor id that is missing from the member list is
 *      shown as "бывший участник #<first 8 characters of the id>" (the person may have left and still have an account); "удалённый
 *      пользователь" is shown only for a user entry without an actor_id. When the server sends a flag or pseudonym, map it in actorOf.
 *      The log is kept 365 days (Q-62 item 3): the oldest period offered is 365 days.
 *   3. The period filter sends `from` (now minus N days); `to` is never sent. The CSV is a plain download link with the same filters
 *      (the ApiClient reads JSON only), on the API of the same origin.
 *   5. `action` and `object_type` are SERVER CODES (`service.update`, `alert_rule`), not text: AuditPage maps the known ones through the
 *      translation tables VERB_KEY / OBJECT_KEY and falls back to the raw code. The contract does not list the codes: extend the maps when it does.
 *   6. The API base `/api/v1` of the CSV link is written here because app/public.ts exposes no api base; use it when it does.
 *   4. `diff` and `object_id` are server text: rendered as text only, shortened, never as HTML. Filters travel in the query string only.
 *
 * Who may see it: audit.view of @dozor/core rbac is owner and admin, company-level: a limited scope gets nothing, an unknown role nothing.
 */
export type AuditItem = ReturnType<typeof PAGE.parse>['items'][number];
export type AuditMember = ReturnType<typeof MEMBERS.parse>[number];

export const PERIOD_DAYS = [7, 30, 90, 365] as const;
export type PeriodDays = (typeof PERIOD_DAYS)[number];
/** The log is kept 365 days (Q-62). */
export const RETENTION_DAYS = 365;

export interface AuditFilters {
  /** user id of the actor */
  readonly actor: string | null;
  /** object type or id, free text, at most 200 characters */
  readonly object: string;
  readonly env: string | null;
  readonly days: PeriodDays;
}

export const DEFAULT_FILTERS: AuditFilters = { actor: null, object: '', env: null, days: 7 };
export const OBJECT_MAX = 200;

export interface AuditPageData {
  readonly items: readonly AuditItem[];
  readonly next: string | null;
}

export interface AuditSource {
  list(filters: AuditFilters, cursor: string | null, signal: AbortSignal): Promise<AuditPageData>;
  listMembers(signal: AbortSignal): Promise<readonly AuditMember[]>;
}

const PAGE = toClient(orgsAudit.response);
const MEMBERS = toClient(orgsMembersList.response);

function isRecord(v: unknown): v is Record<string, unknown> {
  return typeof v === 'object' && v !== null && !Array.isArray(v);
}

export function parseAuditPage(raw: unknown): AuditPageData {
  const page = PAGE.parse(raw);
  return { items: [...page.items], next: page.next_cursor };
}
export function parseMembers(raw: unknown): AuditMember[] {
  return [...MEMBERS.parse(isRecord(raw) && 'items' in raw ? raw['items'] : raw)];
}

/** The query of the filters. Values travel URL-encoded by URLSearchParams: never part of HTML or a path. */
export function filterQuery(filters: AuditFilters, now: number): Record<string, string> {
  const query: Record<string, string> = { from: new Date(now - filters.days * 86_400_000).toISOString() };
  if (filters.actor !== null) query['actor'] = filters.actor;
  const object = filters.object.trim();
  if (object !== '') query['object'] = object.slice(0, OBJECT_MAX);
  if (filters.env !== null) query['env'] = filters.env;
  return query;
}

export function csvHref(orgId: string, filters: AuditFilters, now: number): string {
  const params = new URLSearchParams({ ...filterQuery(filters, now), format: 'csv' });
  return `/api/v1/orgs/${encodeURIComponent(orgId)}/audit?${params.toString()}`;
}

export const PAGE_SIZE = 50;

export function createHttpAuditSource(api: ReturnType<typeof useApi>, orgId: string): AuditSource {
  const org = `/orgs/${encodeURIComponent(orgId)}`;
  return {
    list: (filters, cursor, signal) =>
      api.request({
        path: `${org}/audit`,
        query: { ...filterQuery(filters, Date.now()), limit: PAGE_SIZE, ...(cursor === null ? {} : { cursor }) },
        signal,
        parse: parseAuditPage,
      }),
    listMembers: (signal) => api.request({ path: `${org}/members`, signal, parse: parseMembers }),
  };
}

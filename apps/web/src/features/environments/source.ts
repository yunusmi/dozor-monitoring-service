import type { useApi } from '../../app/public';
import { parseEnvironment, parsePreview, parseSummary, type CopyPreviewRecord, type CopyRequest, type CreateRequest, type EnvironmentRecord, type SummaryRecord } from './contract';

/**
 * The contract (packages/contracts/src/environments) has list, create and copy (with `dry_run`). Rename, archive, the archived list and
 * restore are SERVED by the API through its local descriptors (apps/api/src/modules/services/descriptors.ts, TODO-contracts there) and
 * read here as the controller answers them (environments.controller.ts). One place to change:
 *
 *   1. SERVED (T-350, contract `EnvironmentListItem`): every row of `GET /environments` carries `summary: {services, checks,
 *      open_incidents}` (whole numbers) for the status line of S1: services with an entry for the environment (also switched off),
 *      checks of those services that run in it, incidents not resolved. The archived list (`GET /environments/archived`) carries none.
 *      A missing or malformed summary (an older server) is shown as "no data", never as zero.
 *   2. Rename: `PATCH /environments/{id}` body `{name}` -> 200 Environment. The key is not editable (it is in URLs and tokens).
 *   3. Delete = ARCHIVE (Q-65): `DELETE /environments/{id}` -> 204. Production (key `prod` or `production`, core) is not offered for it
 *      and the API answers 409 `invalid_state` (`field` key) if asked. A 409 `conflict` says an agent (`field` agents), or a member,
 *      invite or token scope (`field` env_scope), names ONLY this environment. Without a readable `field` the screen names both reasons.
 *      A 404 on a retry means it is done.
 *   3a. Restore (30 days): `GET /environments/archived` lists the archived ones that can still be restored (rows plus `archived_at` and
 *      `restorable_until`, ISO times) and `POST /environments/{id}/restore` -> 200 Environment; 409 `invalid_state` when the 30 days
 *      are over (or it is no longer archived), 409 `limit_reached` when the company is full, 404 when it is gone. Only an owner or admin
 *      without a scope limit may ask for either; a limited member gets 403 `env_scope_denied`.
 *   4. A name or key that is taken answers 409 `conflict` with `field` = `body.name` | `body.key` (bare `name` | `key` read too); without
 *      `field` the screen reads it as the name.
 *   5. The copy preview `matched` flag is the CONTRACT's: false = the host did not match the rewrite rule `from`, the address is copied
 *      as is and needs a manual edit. (The T-041 brief reads it as "already present in the target"; the contract wins.)
 *   6. The member's own limited scope: the server returns only the environments in scope; the screen also drops rows outside the
 *      session's list (fails closed).
 *   7. FOR THE API TASK: `rewrite.to` of a copy must contain at least one `{service}` (the contract only checks characters). Without it
 *      every service of the copy would get the same host. The web asks for exactly one (and braces only as `{service}`); the server rule
 *      decides what it accepts and answers 400 `validation_failed` with `field` `rewrite.to` for the rest.
 *   8. FOR THE API TASK: a 409 on `DELETE /environments/{id}` should carry `field` = `agents` | `scopes` | `agents,scopes`; the web
 *      cannot show names of the blocking agents or members yet (ApiError has no details), so it says what kind of thing to reassign.
 *
 * A POST (create, copy) takes the Idempotency-Key of the user ACTION (useActionKey); PATCH and DELETE are idempotent by nature; the
 * preview is a read-like POST that gets a fresh key per call.
 */
export type EnvironmentSummary = SummaryRecord;

export interface EnvironmentRow extends EnvironmentRecord {
  /** null: the server did not say. */
  readonly summary: EnvironmentSummary | null;
  /** Only in the archive list: when it was archived (ISO). null for live ones, or when the server did not say. */
  readonly archivedAt: string | null;
  /** Only in the archive list: the server's last moment of a restore (ISO). null when it did not say (the screen then counts 30 days). */
  readonly restorableUntil?: string | null;
}

export interface EnvironmentsSource {
  list(signal: AbortSignal): Promise<readonly EnvironmentRow[]>;
  create(request: CreateRequest, idempotencyKey: string): Promise<EnvironmentRecord>;
  rename(id: string, name: string): Promise<EnvironmentRecord>;
  /** Archives (Q-65): the environment can be restored for 30 days. */
  remove(id: string): Promise<void>;
  /** The archived environments, newest first. */
  listArchived(signal: AbortSignal): Promise<readonly EnvironmentRow[]>;
  restore(id: string): Promise<EnvironmentRecord>;
  /** `dry_run=true`: creates nothing, answers the preview. */
  previewCopy(sourceId: string, request: CopyRequest): Promise<CopyPreviewRecord>;
  copy(sourceId: string, request: CopyRequest, idempotencyKey: string): Promise<EnvironmentRecord>;
}

function isRecord(v: unknown): v is Record<string, unknown> {
  return typeof v === 'object' && v !== null && !Array.isArray(v);
}

/** An ISO time the browser can read, or null (an unreadable time promises nothing). */
const timeOf = (v: unknown): string | null => (typeof v === 'string' && !Number.isNaN(Date.parse(v)) ? v : null);

/** A body that is not an array is an error (shown with a retry); a row that does not match the contract is an error too: a half list would hide an environment. */
export function parseEnvironmentList(raw: unknown): EnvironmentRow[] {
  if (!Array.isArray(raw)) throw new TypeError('environments: the answer is not a list');
  return (raw as unknown[]).map((row) => {
    const env = parseEnvironment(row);
    if (env === null) throw new TypeError('environments: a row does not match the contract');
    const archivedAt = isRecord(row) ? timeOf(row['archived_at']) : null;
    const restorableUntil = isRecord(row) ? timeOf(row['restorable_until']) : null;
    return { ...env, summary: parseSummary(isRecord(row) ? row['summary'] : undefined), archivedAt, ...(restorableUntil === null ? {} : { restorableUntil }) };
  });
}

/** The last archived first; a row without a readable time goes last (then by id, so the order is stable). */
export function newestArchivedFirst(rows: readonly EnvironmentRow[]): EnvironmentRow[] {
  const at = (row: EnvironmentRow): number => (row.archivedAt === null ? Number.NEGATIVE_INFINITY : Date.parse(row.archivedAt));
  return [...rows].sort((a, b) => at(b) - at(a) || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
}

function parseOneEnvironment(raw: unknown): EnvironmentRecord {
  const env = parseEnvironment(raw);
  if (env === null) throw new TypeError('environments: the answer does not match the contract');
  return env;
}

function parseOnePreview(raw: unknown): CopyPreviewRecord {
  const preview = parsePreview(raw);
  if (preview === null) throw new TypeError('environments: the preview does not match the contract');
  return preview;
}

export const ENVIRONMENTS_PATH = '/environments';

export function createHttpEnvironmentsSource(api: ReturnType<typeof useApi>): EnvironmentsSource {
  const one = (id: string): string => `${ENVIRONMENTS_PATH}/${encodeURIComponent(id)}`;
  return {
    list: (signal) => api.request({ path: ENVIRONMENTS_PATH, signal, parse: parseEnvironmentList }),
    create: (request, idempotencyKey) => api.request({ method: 'POST', path: ENVIRONMENTS_PATH, body: request, idempotencyKey, parse: parseOneEnvironment }),
    rename: (id, name) => api.request({ method: 'PATCH', path: one(id), body: { name }, parse: parseOneEnvironment }),
    // the API answers in the order the environments were created (T-167): the screen shows the last archived first
    listArchived: (signal) => api.request({ path: `${ENVIRONMENTS_PATH}/archived`, signal, parse: (raw) => newestArchivedFirst(parseEnvironmentList(raw)) }),
    restore: (id) => api.request({ method: 'POST', path: `${one(id)}/restore`, idempotencyKey: api.newIdempotencyKey(), parse: parseOneEnvironment }),
    remove: (id) => api.request({ method: 'DELETE', path: one(id), parse: () => undefined }),
    previewCopy: (sourceId, request) => api.request({ method: 'POST', path: `${one(sourceId)}/copy`, query: { dry_run: true }, body: request, idempotencyKey: api.newIdempotencyKey(), parse: parseOnePreview }),
    copy: (sourceId, request, idempotencyKey) => api.request({ method: 'POST', path: `${one(sourceId)}/copy`, body: request, idempotencyKey, parse: parseOneEnvironment }),
  };
}

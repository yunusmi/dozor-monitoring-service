// Rows of status pages and their components as this module reads and writes them, in the transaction of the request. The ops tables
// have no models in the API, so this is raw SQL with `$n` parameters (always with org_id, like the incidents module).
// Locks (backend.md): the company row with KEY SHARE before an insert that names it (a page, a component, the audit entry), the page
// row with NO KEY UPDATE for a change (only non-key columns change; the components are rewritten under it).
import type { TenantScope } from '@dozor/database/client';
import { uuidv7 } from '@dozor/database/client';
import { ApiError, type ApiModels, type Cursor, FoundationError, type RequestContext } from '../../app/index.ts';
import { date, dateOrNull, ids, int, object, type Row, str, strOrNull } from '../public/rows.ts';

export type Tenant = TenantScope<ApiModels>;
export type JsonObject = Readonly<Record<string, unknown>>;

export interface StoredComponent {
  readonly id: string;
  readonly name: string;
  readonly position: number;
  readonly serviceIds: readonly string[];
}

export interface StoredPage {
  readonly id: string;
  readonly name: string;
  readonly slug: string;
  readonly customDomain: string | null;
  readonly domainVerifiedAt: Date | null;
  readonly options: JsonObject;
  readonly createdAt: Date;
  readonly components: readonly StoredComponent[];
}

export interface ComponentWrite {
  /** The id of a component of this page the entry keeps (ComponentInput.id, lower case), or undefined: matched by name. */
  readonly id?: string;
  readonly name: string;
  readonly serviceIds: readonly string[];
}

const PAGE_COLUMNS = 'id, name, slug, custom_domain, domain_verified_at, options, created_at';

export function tenantOf(ctx: RequestContext): Tenant {
  if (ctx.tenant === null) throw new FoundationError('a company route runs in a tenant scope');
  return ctx.tenant;
}

export const pageNotFound = (): ApiError => new ApiError('not_found', 'no such status page');

export async function shareCompany(tenant: Tenant): Promise<void> {
  const { models, transaction, orgId } = tenant;
  await models.Org.findOne({ where: { id: orgId }, attributes: ['id'], transaction, lock: transaction.LOCK.KEY_SHARE });
}

async function componentsOf(tenant: Tenant, pageIds: readonly string[]): Promise<Map<string, StoredComponent[]>> {
  const out = new Map<string, StoredComponent[]>();
  if (pageIds.length === 0) return out;
  const rows = await tenant.query(
    'SELECT id, page_id, name, position, service_ids FROM status_components WHERE org_id = $1 AND page_id = ANY ($2::uuid[]) ORDER BY page_id, position',
    [tenant.orgId, [...pageIds]],
  );
  for (const row of rows) {
    const pageId = str(row, 'page_id');
    const list = out.get(pageId) ?? [];
    list.push({ id: str(row, 'id'), name: str(row, 'name'), position: int(row, 'position'), serviceIds: ids(row, 'service_ids') });
    out.set(pageId, list);
  }
  return out;
}

function stored(row: Row, components: readonly StoredComponent[]): StoredPage {
  return {
    id: str(row, 'id'),
    name: str(row, 'name'),
    slug: str(row, 'slug'),
    customDomain: strOrNull(row, 'custom_domain'),
    domainVerifiedAt: dateOrNull(row, 'domain_verified_at'),
    options: object(row, 'options'),
    createdAt: date(row, 'created_at'),
    components,
  };
}

/** One page of the list, newest first by (created_at, id); `limit + 1` rows so the caller knows whether there is a next page. */
export async function listPages(tenant: Tenant, cursor: Cursor | undefined, limit: number): Promise<StoredPage[]> {
  const rows =
    cursor === undefined
      ? await tenant.query(`SELECT ${PAGE_COLUMNS} FROM status_pages WHERE org_id = $1 ORDER BY created_at DESC, id DESC LIMIT $2`, [tenant.orgId, limit + 1])
      : await tenant.query(
          `SELECT ${PAGE_COLUMNS} FROM status_pages WHERE org_id = $1 AND (created_at, id) < ($2::timestamptz, $3::uuid) ORDER BY created_at DESC, id DESC LIMIT $4`,
          [tenant.orgId, cursor.at, cursor.id, limit + 1],
        );
  const components = await componentsOf(tenant, rows.map((row) => str(row, 'id')));
  return rows.map((row) => stored(row, components.get(str(row, 'id')) ?? []));
}

export async function loadPage(tenant: Tenant, id: string, lock: 'none' | 'change'): Promise<StoredPage | null> {
  const [row] = await tenant.query(`SELECT ${PAGE_COLUMNS} FROM status_pages WHERE org_id = $1 AND id = $2${lock === 'change' ? ' FOR NO KEY UPDATE' : ''}`, [tenant.orgId, id]);
  if (row === undefined) return null;
  return stored(row, (await componentsOf(tenant, [id])).get(id) ?? []);
}

export async function reloadPage(tenant: Tenant, id: string): Promise<StoredPage> {
  const page = await loadPage(tenant, id, 'none');
  if (page === null) throw new FoundationError('a status page written in this transaction is missing');
  return page;
}

export interface PageWrite {
  readonly name: string;
  readonly slug: string;
  readonly customDomain: string | null;
  readonly domainVerifiedAt: Date | null;
  readonly options: JsonObject;
}

export async function insertPage(tenant: Tenant, page: PageWrite): Promise<string> {
  const id = uuidv7();
  await tenant.query(
    'INSERT INTO status_pages (org_id, id, name, slug, custom_domain, domain_verified_at, options) VALUES ($1, $2, $3, $4, $5, $6, $7::jsonb)',
    [tenant.orgId, id, page.name, page.slug, page.customDomain, page.domainVerifiedAt, JSON.stringify(page.options)],
  );
  return id;
}

const PATCH_COLUMNS = { name: 'name', slug: 'slug', customDomain: 'custom_domain', domainVerifiedAt: 'domain_verified_at', options: 'options' } as const;

export async function updatePage(tenant: Tenant, id: string, patch: Partial<PageWrite>): Promise<void> {
  const sets: string[] = [];
  const values: unknown[] = [tenant.orgId, id];
  for (const key of Object.keys(PATCH_COLUMNS) as (keyof typeof PATCH_COLUMNS)[]) {
    if (!(key in patch)) continue;
    const value = patch[key];
    values.push(key === 'options' ? JSON.stringify(value) : value);
    sets.push(`${PATCH_COLUMNS[key]} = $${String(values.length)}${key === 'options' ? '::jsonb' : ''}`);
  }
  if (sets.length === 0) return;
  await tenant.query(`UPDATE status_pages SET ${sets.join(', ')} WHERE org_id = $1 AND id = $2`, values);
}

/** Every service id the components name must be a service of the company: a clear 422 instead of the trigger's 409. */
export async function assertServicesExist(tenant: Tenant, components: readonly ComponentWrite[]): Promise<void> {
  const wanted = [...new Set(components.flatMap((component) => component.serviceIds))];
  if (wanted.length === 0) return;
  const [row] = await tenant.query('SELECT count(*)::int AS n FROM services WHERE org_id = $1 AND id = ANY ($2::uuid[])', [tenant.orgId, wanted]);
  if (row === undefined || int(row, 'n') !== wanted.length) throw new ApiError('validation_failed', 'a component names a service that does not exist', { field: 'body.components' });
}

/**
 * The ids the entries name (ComponentInput.id) must be components of this page, each at most once: 400 validation_failed on
 * `body.components.<n>.id` otherwise (a new page has no components, so any id is refused there). Before anything is written.
 */
export function assertComponentIds(old: readonly Pick<StoredComponent, 'id'>[], next: readonly ComponentWrite[]): void {
  const own = new Set(old.map((component) => component.id));
  const named = new Set<string>();
  for (const [index, component] of next.entries()) {
    if (component.id === undefined) continue;
    const field = `body.components.${String(index)}.id`;
    if (!own.has(component.id)) throw new ApiError('validation_failed', 'no such component on this page', { field });
    if (named.has(component.id)) throw new ApiError('validation_failed', 'the same component is listed twice', { field });
    named.add(component.id);
  }
}

/**
 * The ids the new list keeps (subscriptions name components by id): an entry that names its id keeps it (assertComponentIds);
 * otherwise a component whose name is unchanged keeps its id, each old id at most once, first come first served, never one another
 * entry named; any other gets a new id. Pure, for tests.
 */
export function keepIds(old: readonly Pick<StoredComponent, 'id' | 'name'>[], next: readonly ComponentWrite[], newId: () => string): string[] {
  assertComponentIds(old, next);
  const named = new Set(next.flatMap((component) => (component.id === undefined ? [] : [component.id])));
  const free = new Map<string, string[]>();
  for (const component of old) if (!named.has(component.id)) free.set(component.name, [...(free.get(component.name) ?? []), component.id]);
  return next.map((component) => component.id ?? free.get(component.name)?.shift() ?? newId());
}

/** Replaces the components of a page (the order of the list is the display order). */
export async function writeComponents(tenant: Tenant, pageId: string, old: readonly StoredComponent[], next: readonly ComponentWrite[]): Promise<void> {
  const newIds = keepIds(old, next, uuidv7);
  if (old.length > 0) await tenant.query('DELETE FROM status_components WHERE org_id = $1 AND page_id = $2', [tenant.orgId, pageId]);
  for (const [position, component] of next.entries()) {
    await tenant.query('INSERT INTO status_components (org_id, id, page_id, name, position, service_ids) VALUES ($1, $2, $3, $4, $5, $6::uuid[])', [
      tenant.orgId,
      newIds[position] ?? uuidv7(),
      pageId,
      component.name,
      position,
      [...component.serviceIds],
    ]);
  }
}

/** What the audit log keeps of a page: no options body (customer text of any size), only its keys. */
export function pageAudit(page: StoredPage): Record<string, unknown> {
  return {
    id: page.id,
    name: page.name,
    slug: page.slug,
    custom_domain: page.customDomain,
    domain_verified_at: page.domainVerifiedAt?.toISOString() ?? null,
    option_keys: Object.keys(page.options).sort().join(','),
    components: page.components.map((component) => `${component.id}:${component.name}:${String(component.serviceIds.length)}`).join('|'),
  };
}

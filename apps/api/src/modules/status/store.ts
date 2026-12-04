// Rows of status pages and their components as this module reads and writes them, in the transaction of the request.
// Locks (backend.md): the company row with KEY SHARE before an insert that names it (a page, a component, the audit entry), the page
// row with NO KEY UPDATE for a change (only non-key columns change; the components are rewritten under it).
import type { TenantScope } from '@dozor/database/client';
import { uuidv7 } from '@dozor/database/client';
import { Op } from 'sequelize';
import { ApiError, type ApiModels, FoundationError, keysetQuery, type Cursor, type RequestContext } from '../../app/index.ts';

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
  readonly name: string;
  readonly serviceIds: readonly string[];
}

const PAGE_ATTRIBUTES = ['id', 'name', 'slug', 'customDomain', 'domainVerifiedAt', 'options', 'createdAt'];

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
  const { models, transaction } = tenant;
  const rows = await models.StatusComponent.findAll({
    where: { pageId: { [Op.in]: [...pageIds] } },
    attributes: ['id', 'pageId', 'name', 'position', 'serviceIds'],
    order: [['pageId', 'ASC'], ['position', 'ASC']],
    transaction,
  });
  for (const row of rows) {
    const list = out.get(row.pageId) ?? [];
    list.push({ id: row.id, name: row.name, position: row.position, serviceIds: [...row.serviceIds] });
    out.set(row.pageId, list);
  }
  return out;
}

interface PageRow {
  readonly id: string;
  readonly name: string;
  readonly slug: string;
  readonly customDomain: string | null;
  readonly domainVerifiedAt: Date | null;
  readonly options: unknown;
  readonly createdAt: Date;
}

function isObject(value: unknown): value is JsonObject {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function stored(row: PageRow, components: readonly StoredComponent[]): StoredPage {
  return {
    id: row.id,
    name: row.name,
    slug: row.slug,
    customDomain: row.customDomain,
    domainVerifiedAt: row.domainVerifiedAt,
    options: isObject(row.options) ? row.options : {},
    createdAt: row.createdAt,
    components,
  };
}

/** One page of the list, newest first; `limit + 1` rows are read so the caller knows whether there is a next page. */
export async function listPages(tenant: Tenant, cursor: Cursor | undefined, limit: number): Promise<StoredPage[]> {
  const { models, transaction } = tenant;
  const page = keysetQuery(cursor, limit, 'createdAt', 'id');
  const rows = await models.StatusPage.findAll({ where: page.where(), attributes: PAGE_ATTRIBUTES, order: page.order, limit: page.limit, transaction });
  const components = await componentsOf(tenant, rows.map((row) => row.id));
  return rows.map((row) => stored(row, components.get(row.id) ?? []));
}

export async function loadPage(tenant: Tenant, id: string, lock: 'none' | 'change'): Promise<StoredPage | null> {
  const { models, transaction } = tenant;
  const row = await models.StatusPage.findOne({
    where: { id },
    attributes: PAGE_ATTRIBUTES,
    transaction,
    ...(lock === 'change' ? { lock: transaction.LOCK.NO_KEY_UPDATE } : {}),
  });
  if (row === null) return null;
  return stored(row, (await componentsOf(tenant, [row.id])).get(row.id) ?? []);
}

export async function reloadPage(tenant: Tenant, id: string): Promise<StoredPage> {
  const page = await loadPage(tenant, id, 'none');
  if (page === null) throw new FoundationError('a status page written in this transaction is missing');
  return page;
}

/** Every service id the components name must be a service of the company: a clear 422 instead of the trigger's 409. */
export async function assertServicesExist(tenant: Tenant, components: readonly ComponentWrite[]): Promise<void> {
  const wanted = [...new Set(components.flatMap((component) => component.serviceIds))];
  if (wanted.length === 0) return;
  const { models, transaction } = tenant;
  const found = await models.Service.count({ where: { id: { [Op.in]: wanted } }, transaction });
  if (found !== wanted.length) throw new ApiError('validation_failed', 'a component names a service that does not exist', { field: 'body.components' });
}

/**
 * The ids the new list keeps: a component whose name is unchanged keeps its id (subscriptions name components by id), each old id
 * at most once, first come first served; any other gets a new id. Pure, for tests.
 */
export function keepIds(old: readonly Pick<StoredComponent, 'id' | 'name'>[], next: readonly ComponentWrite[], newId: () => string): string[] {
  const free = new Map<string, string[]>();
  for (const component of old) free.set(component.name, [...(free.get(component.name) ?? []), component.id]);
  return next.map((component) => {
    const ids = free.get(component.name);
    const id = ids?.shift();
    return id ?? newId();
  });
}

/** Replaces the components of a page (the order of the list is the display order). */
export async function writeComponents(tenant: Tenant, pageId: string, old: readonly StoredComponent[], next: readonly ComponentWrite[]): Promise<void> {
  const { models, transaction, orgId } = tenant;
  const ids = keepIds(old, next, uuidv7);
  if (old.length > 0) await models.StatusComponent.destroy({ where: { pageId }, transaction });
  if (next.length === 0) return;
  await models.StatusComponent.bulkCreate(
    next.map((component, position) => ({ orgId, id: ids[position] ?? uuidv7(), pageId, name: component.name, position, serviceIds: [...component.serviceIds] })),
    { transaction },
  );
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
    components: page.components.map((component) => `${component.id}:${component.name}:${component.serviceIds.length}`).join('|'),
  };
}

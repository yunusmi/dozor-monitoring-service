import { z } from 'zod';
import { JsonPayload, NONE, Name, Page, Slug, Timestamp, USER, Uuid, defineEndpoint, list, pageQueryShape, text } from '../common/index.ts';

export const DomainName = text(253, 1).regex(/^(?=.{1,253}$)([a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,63}$/);
export const MAX_COMPONENTS = 100;

export const Component = z.object({ id: Uuid, name: Name, position: z.int().min(0), service_ids: list(Uuid, 1000) });
export const ComponentInput = z.strictObject({ name: Name, service_ids: z.array(Uuid).max(1000) });

/** The longest automatic message: the bound of a status update (IncidentStatusPageRequest.message, the column). */
export const MAX_CRITICAL_MESSAGE = 4000;
/**
 * The keys of `options` the server reads (T-268); `options` stays a free object and every other key is kept as it is. A key that is
 * present must have its type (the API answers 422 on `body.options.<key>` otherwise).
 *  - `critical_template` (BUSINESS_LOGIC 7): when a Critical incident opens on a service the page shows, the worker publishes ONE update
 *    (state `investigating`) per incident and page with the text `critical_message`. Off when missing (off by default). The on-call
 *    person edits it afterwards by publishing the next update of the incident (POST /incidents/{id}/status-page).
 *  - `critical_message`: the text of that update, as it is (no placeholders). Missing or blank: nothing is published (reported).
 */
export const StatusPageServerOptions = z.object({
  critical_template: z.boolean().optional(),
  critical_message: text(MAX_CRITICAL_MESSAGE).optional(),
});
export type StatusPageServerOptions = z.infer<typeof StatusPageServerOptions>;

export const StatusPage = z.object({
  id: Uuid,
  name: Name,
  slug: Slug,
  custom_domain: DomainName.nullable(),
  domain_verified_at: Timestamp.nullable(),
  /** Look and feel options; the structure belongs to the status page task. */
  options: JsonPayload,
  components: list(Component, MAX_COMPONENTS),
});
export const CreateStatusPageRequest = z.strictObject({
  name: Name,
  slug: Slug,
  custom_domain: DomainName.nullable().optional(),
  options: JsonPayload.optional(),
  /** The order of the array is the display order. */
  components: z.array(ComponentInput).max(MAX_COMPONENTS),
});
export const UpdateStatusPageRequest = z.strictObject({
  name: Name.optional(),
  slug: Slug.optional(),
  custom_domain: DomainName.nullable().optional(),
  options: JsonPayload.optional(),
  components: z.array(ComponentInput).max(MAX_COMPONENTS).optional(),
});

/** What the customer must publish in DNS to prove the domain. */
export const DnsChallenge = z.object({ type: z.literal('TXT'), name: text(253), content: text(512) });
export const VerifyDomainResult = z.object({
  verified: z.boolean(),
  domain_verified_at: Timestamp.nullable(),
  challenge: DnsChallenge.optional(),
});

const IdParams = z.strictObject({ id: Uuid });

/** Status pages */
export const statusPagesList = defineEndpoint({ ...NONE, id: 'statusPages.list', action: 'status_page.view', method: 'GET', path: '/api/v1/status-pages', auth: USER, query: z.strictObject(pageQueryShape), response: Page(StatusPage), summary: 'Status pages' });

/** Create a status page */
export const statusPagesCreate = defineEndpoint({ ...NONE, id: 'statusPages.create', action: 'status_page.manage', minRole: 'engineer', fieldRoles: { custom_domain: 'admin' }, method: 'POST', path: '/api/v1/status-pages', auth: USER, body: CreateStatusPageRequest, response: StatusPage, summary: 'Create a status page' });

/** Change a status page */
export const statusPagesUpdate = defineEndpoint({ ...NONE, id: 'statusPages.update', action: 'status_page.manage', minRole: 'engineer', fieldRoles: { custom_domain: 'admin' }, method: 'PATCH', path: '/api/v1/status-pages/{id}', auth: USER, params: IdParams, body: UpdateStatusPageRequest, response: StatusPage, summary: 'Change a status page' });

/** Check the DNS proof of the custom domain */
export const statusPagesVerifyDomain = defineEndpoint({ ...NONE, id: 'statusPages.verifyDomain', action: 'status_page.domain', minRole: 'admin', method: 'POST', path: '/api/v1/status-pages/{id}/verify-domain', auth: USER, params: IdParams, response: VerifyDomainResult, status: 200, summary: 'Check the DNS proof of the custom domain' });

export const endpoints = [statusPagesList, statusPagesCreate, statusPagesUpdate, statusPagesVerifyDomain] as const;

import { z } from 'zod';
import { JsonPayload, NONE, Name, Page, Slug, Timestamp, USER, Uuid, defineEndpoint, list, pageQueryShape, text } from '../common/index.ts';

export const DomainName = text(253, 1).regex(/^(?=.{1,253}$)([a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,63}$/);
export const MAX_COMPONENTS = 100;

export const Component = z.object({ id: Uuid, name: Name, position: z.int().min(0), service_ids: list(Uuid, 1000) });
/**
 * One component of the list a create or a change sends (the list replaces the page's components; its order is the display order).
 * `id` (optional, T-269): the id of a component of THIS page that the entry keeps, so subscriptions to it survive a rename and a
 * reorder; an id the page does not have, or one named twice, is 400 validation_failed on `body.components.<n>.id` (a new page has no components yet).
 * Without `id` the server keeps the id of a component whose name is unchanged (first come first served), else makes a new one.
 */
export const ComponentInput = z.strictObject({ id: Uuid.optional(), name: Name, service_ids: z.array(Uuid).max(1000) });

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

/**
 * The page as the editor reads it (list, create, change; T-269): the page plus the TXT record that proves its custom domain, so the
 * editor shows it before the first check. null without a custom domain. StatusPage itself stays as it was (additive).
 */
export const StatusPageView = StatusPage.extend({ public_url: z.url({ protocol: /^https?$/ }).nullable(), domain_challenge: DnsChallenge.nullable() });

/** States of the editor's preview: the public states plus `unknown`, a day or a component without any judged result. */
export const PREVIEW_STATES = ['operational', 'degraded', 'partial_outage', 'major_outage', 'maintenance', 'unknown'] as const;
export const PreviewState = z.enum(PREVIEW_STATES);
export const MAX_PREVIEW_DAYS = 90;
export const PreviewComponent = z.object({
  state: PreviewState,
  uptime: z.number().min(0).max(100).nullable(),
  response_ms: z.number().min(0).nullable(),
  /** Oldest first, one state per day (UTC until the page time zone is used). */
  days: list(PreviewState, MAX_PREVIEW_DAYS),
});
/** Ids of incidents and updates are the opaque public ids of @dozor/contracts/public (PublicId), never internal ones. */
export const PreviewUpdate = z.object({ id: Uuid, at: Timestamp, body: text(4000) });
export const PreviewIncident = z.object({ id: Uuid, title: text(300), updates: list(PreviewUpdate, 200) });
export const PreviewFeed = z.object({
  notice: z.object({ title: text(300), body: text(4000) }).nullable(),
  /** Keyed by the id of the component of the page. */
  components: z.record(Uuid, PreviewComponent),
  incidents: list(PreviewIncident, 100),
});

const IdParams = z.strictObject({ id: Uuid });

/** Status pages */
export const statusPagesList = defineEndpoint({ ...NONE, id: 'statusPages.list', action: 'status_page.view', method: 'GET', path: '/api/v1/status-pages', auth: USER, query: z.strictObject(pageQueryShape), response: Page(StatusPageView), summary: 'Status pages' });

/** Create a status page */
export const statusPagesCreate = defineEndpoint({ ...NONE, id: 'statusPages.create', action: 'status_page.manage', minRole: 'engineer', fieldRoles: { custom_domain: 'admin' }, method: 'POST', path: '/api/v1/status-pages', auth: USER, body: CreateStatusPageRequest, response: StatusPageView, summary: 'Create a status page' });

/** Change a status page */
export const statusPagesUpdate = defineEndpoint({ ...NONE, id: 'statusPages.update', action: 'status_page.manage', minRole: 'engineer', fieldRoles: { custom_domain: 'admin' }, method: 'PATCH', path: '/api/v1/status-pages/{id}', auth: USER, params: IdParams, body: UpdateStatusPageRequest, response: StatusPageView, summary: 'Change a status page' });

/** Check the DNS proof of the custom domain */
export const statusPagesVerifyDomain = defineEndpoint({ ...NONE, id: 'statusPages.verifyDomain', action: 'status_page.domain', minRole: 'admin', method: 'POST', path: '/api/v1/status-pages/{id}/verify-domain', auth: USER, params: IdParams, response: VerifyDomainResult, status: 200, summary: 'Check the DNS proof of the custom domain' });

/** What the public page shows now: the live preview of the editor (T-092) */
export const statusPagesPreview = defineEndpoint({ ...NONE, id: 'statusPages.preview', action: 'status_page.view', method: 'GET', path: '/api/v1/status-pages/{id}/preview', auth: USER, params: IdParams, response: PreviewFeed, summary: 'What the public page shows now (the live preview of the editor)' });

/** A point-in-time answer only. The unique constraint still decides on create. */
export const statusPagesAvailability = defineEndpoint({ ...NONE, id: 'statusPages.availability', action: 'status_page.manage', minRole: 'engineer', method: 'GET', path: '/api/v1/status-pages/availability', auth: USER, query: z.strictObject({ slug: Slug }), response: z.object({ available: z.boolean() }), summary: 'Check whether a status page address is available' });

export const endpoints = [statusPagesList, statusPagesCreate, statusPagesUpdate, statusPagesVerifyDomain, statusPagesPreview, statusPagesAvailability] as const;

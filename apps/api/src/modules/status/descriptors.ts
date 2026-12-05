// Endpoints of the status page editor (P1, T-092). The contract of @dozor/contracts/status-pages has the routes; what it lacks is
// added here as TODO-contracts (move to packages/contracts/src/status-pages and drop the local copies):
//  - TODO-contract 1: StatusPage carries `domain_challenge` (the TXT record to publish), so the editor can show it before the first
//    check (T-092 review). The list, create and update routes answer the extended page; their ids and paths are the contract's.
//  - TODO-contract 2: GET /api/v1/status-pages/{id}/preview, the live preview the editor of T-092 assumed (apps/web features/status
//    source.ts: `{notice, components: {<component id>: {state, uptime, response_ms, days[]}}, incidents: [...]}`).
//  - TODO-contract 3: ComponentInput has no `id`: a PATCH replaces the list and the server keeps the id of a component whose name
//    did not change (store.ts), so subscriptions to it survive a reorder. An optional `id` in ComponentInput would make this exact.
import { z } from 'zod';
import { type Endpoint, NONE, Page, type ResponseSpec, Timestamp, USER, Uuid, defineEndpoint, list, text } from '@dozor/contracts/common';
import { DnsChallenge, StatusPage, statusPagesCreate, statusPagesList, statusPagesUpdate } from '@dozor/contracts/status-pages';

/** The page as the editor reads it: the contract's page plus the TXT record of its custom domain (null without a domain). */
export const StatusPageAnswer = StatusPage.extend({ domain_challenge: DnsChallenge.nullable() });

/** The same endpoint (id, path, rights, body) with another primary response schema. */
export function answering<E extends Endpoint, R extends z.ZodType>(endpoint: E, response: R): Omit<E, 'response' | 'responses'> & { readonly response: R; readonly responses: readonly ResponseSpec[] } {
  const [primary, ...others] = endpoint.responses;
  if (primary === undefined) throw new TypeError(`${endpoint.id} has no primary response`);
  return { ...endpoint, response, responses: [{ ...primary, schema: response }, ...others] };
}

export const statusPagesListAnswer = answering(statusPagesList, Page(StatusPageAnswer));
export const statusPagesCreateAnswer = answering(statusPagesCreate, StatusPageAnswer);
export const statusPagesUpdateAnswer = answering(statusPagesUpdate, StatusPageAnswer);

/** States of the preview; `unknown` is a day or a component without any judged result. */
export const PREVIEW_STATES = ['operational', 'degraded', 'partial_outage', 'major_outage', 'maintenance', 'unknown'] as const;
const PreviewState = z.enum(PREVIEW_STATES);

export const PreviewComponent = z.object({
  state: PreviewState,
  uptime: z.number().min(0).max(100).nullable(),
  response_ms: z.number().min(0).nullable(),
  /** Oldest first, one state per day (UTC). */
  days: list(PreviewState, 90),
});
export const PreviewUpdate = z.object({ id: Uuid, at: Timestamp, body: text(4000) });
export const PreviewIncident = z.object({ id: Uuid, title: text(300), updates: list(PreviewUpdate, 200) });
export const PreviewFeed = z.object({
  notice: z.object({ title: text(300), body: text(4000) }).nullable(),
  /** Keyed by the id of the component of the page. */
  components: z.record(Uuid, PreviewComponent),
  incidents: list(PreviewIncident, 100),
});

export const statusPagesPreview = defineEndpoint({
  ...NONE,
  id: 'statusPages.preview',
  action: 'status_page.view',
  method: 'GET',
  path: '/api/v1/status-pages/{id}/preview',
  auth: USER,
  params: z.strictObject({ id: Uuid }),
  response: PreviewFeed,
  summary: 'What the public page shows now (the live preview of the editor)',
});

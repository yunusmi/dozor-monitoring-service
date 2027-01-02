import { describe, expect, it } from 'vitest';
import { toClient } from '../common/index.ts';
import {
  ComponentInput,
  CreateStatusPageRequest,
  MAX_PREVIEW_DAYS,
  PreviewFeed,
  StatusPage,
  StatusPageView,
  endpoints,
  statusPagesAvailability,
  statusPagesCreate,
  statusPagesList,
  statusPagesPreview,
  statusPagesUpdate,
} from './index.ts';

const ID = '018f0000-0000-7000-8000-000000000001';
const SERVICE = '018f0000-0000-7000-8000-0000000000a1';
it('checks a slug without returning an owner', () => {
  expect(statusPagesAvailability.query.safeParse({ slug: 'my-page' }).success).toBe(true);
  expect(statusPagesAvailability.query.safeParse({ slug: 'bad slug' }).success).toBe(false);
  expect(statusPagesAvailability.response.parse({ available: false, owner: 'hidden' })).toEqual({ available: false });
});

const page = { public_url: null, id: ID, name: 'Acme', slug: 'acme', custom_domain: null, domain_verified_at: null, options: {}, components: [] };
const challenge = { type: 'TXT', name: '_dozor-verification.status.acme.io', content: 'dozor-verification=abc' };

describe('status pages contract (T-269, additive)', () => {
  it('public_url accepts https, loopback http (dev stands) and null; other schemes are refused (T-507)', () => {
    const view = (public_url: string | null) => StatusPageView.safeParse({ ...page, public_url, domain_challenge: null }).success;
    expect(view('https://status.acme.io')).toBe(true);
    expect(view('https://dozor.run/s/acme')).toBe(true);
    expect(view('http://localhost:4321/acme')).toBe(true);
    expect(view('http://127.0.0.1:4321/acme')).toBe(true);
    expect(view(null)).toBe(true);
    expect(view('javascript:alert(1)')).toBe(false);
    expect(view('ftp://acme.io/x')).toBe(false);
  });

  it('StatusPage is unchanged: a page without domain_challenge still parses', () => {
    expect(StatusPage.safeParse(page).success).toBe(true);
    expect(Object.keys(StatusPage.shape)).not.toContain('domain_challenge');
  });

  it('StatusPageView carries domain_challenge: required, a TXT record or null', () => {
    expect(StatusPageView.safeParse({ ...page, domain_challenge: null }).success).toBe(true);
    expect(StatusPageView.safeParse({ ...page, domain_challenge: challenge }).success).toBe(true);
    expect(StatusPageView.safeParse(page).success).toBe(false);
    expect(StatusPageView.safeParse({ ...page, domain_challenge: { ...challenge, type: 'CNAME' } }).success).toBe(false);
    expect(StatusPageView.safeParse({ ...page, domain_challenge: { ...challenge, content: 'x'.repeat(513) } }).success).toBe(false);
  });

  it('list, create and update answer the view; ids, paths and bodies stay', () => {
    expect(statusPagesList.response.shape.items.element).toBe(StatusPageView);
    expect(statusPagesCreate.response).toBe(StatusPageView);
    expect(statusPagesUpdate.response).toBe(StatusPageView);
    expect([statusPagesList.id, statusPagesCreate.id, statusPagesUpdate.id]).toEqual(['statusPages.list', 'statusPages.create', 'statusPages.update']);
    expect(statusPagesCreate.body).toBe(CreateStatusPageRequest);
  });

  it('an older client reading the view with the open schema of StatusPage keeps working', () => {
    expect(toClient(StatusPage).safeParse({ ...page, domain_challenge: challenge }).success).toBe(true);
  });

  it('ComponentInput.id is optional, a UUID; nothing else is added', () => {
    expect(ComponentInput.safeParse({ name: 'API', service_ids: [SERVICE] }).success).toBe(true);
    expect(ComponentInput.safeParse({ id: ID, name: 'API', service_ids: [SERVICE] }).success).toBe(true);
    expect(ComponentInput.safeParse({ id: 'not-a-uuid', name: 'API', service_ids: [] }).success).toBe(false);
    expect(ComponentInput.safeParse({ id: null, name: 'API', service_ids: [] }).success).toBe(false);
    expect(ComponentInput.safeParse({ name: 'API', service_ids: [], position: 1 }).success).toBe(false);
  });

  it('preview: GET with the page id, status_page.view, the bounded feed', () => {
    expect(statusPagesPreview).toMatchObject({ id: 'statusPages.preview', method: 'GET', path: '/api/v1/status-pages/{id}/preview', action: 'status_page.view', minRole: 'viewer', audited: false });
    expect(endpoints).toContain(statusPagesPreview);
    expect(statusPagesPreview.params.safeParse({ id: 'x' }).success).toBe(false);
    const component = { state: 'unknown', uptime: null, response_ms: null, days: ['operational', 'unknown'] };
    const feed = { notice: null, components: { [ID]: component }, incidents: [{ id: ID, title: 'API', updates: [{ id: ID, at: '2026-12-05T12:00:00.000Z', body: 'ok' }] }] };
    expect(PreviewFeed.safeParse(feed).success).toBe(true);
    expect(PreviewFeed.safeParse({ ...feed, components: { 'not-a-uuid': component } }).success).toBe(false);
    expect(PreviewFeed.safeParse({ ...feed, components: { [ID]: { ...component, state: 'broken' } } }).success).toBe(false);
    expect(PreviewFeed.safeParse({ ...feed, components: { [ID]: { ...component, uptime: 100.5 } } }).success).toBe(false);
    expect(PreviewFeed.safeParse({ ...feed, components: { [ID]: { ...component, days: Array.from({ length: MAX_PREVIEW_DAYS + 1 }, () => 'unknown') } } }).success).toBe(false);
  });
});

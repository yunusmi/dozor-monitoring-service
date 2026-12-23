import { z } from 'zod';
import { describe, expect, it } from 'vitest';
import {
  DomainAnswer,
  DomainParams,
  LinkTokenBody,
  MAX_HOST_PARAM,
  PublicId,
  PublicIncident,
  PublicMaintenance,
  PublicPageName,
  PublicStatus,
  SubscribeAccepted,
  SubscribeRequest,
  SubscriptionConfirmed,
  SubscriptionStopped,
  endpoints,
  publicDomain,
  publicFeed,
  publicSubscribe,
  publicSubscriptionConfirm,
  publicSubscriptionUnsubscribe,
} from './index.ts';

describe('public contract (T-269, additive)', () => {
  it('the RSS feed is a descriptor with its own content type', () => {
    expect(publicFeed).toMatchObject({ id: 'public.feed', method: 'GET', path: '/public/v1/{page}/feed.rss', minRole: null, action: null, audited: false });
    expect(publicFeed.responses).toEqual([expect.objectContaining({ status: 200, contentType: 'application/rss+xml', binary: false })]);
    expect(publicFeed.auth).toEqual([{ kind: 'public' }]);
  });

  it('confirm and unsubscribe: POST 200, public, not audited, no Idempotency-Key', () => {
    for (const [endpoint, path] of [
      [publicSubscriptionConfirm, '/public/v1/{page}/subscriptions/confirm'],
      [publicSubscriptionUnsubscribe, '/public/v1/{page}/subscriptions/unsubscribe'],
    ] as const) {
      expect(endpoint).toMatchObject({ method: 'POST', path, status: 200, audited: false, idempotent: false, storeResponse: false, minRole: null });
      expect(endpoint.body).toBe(LinkTokenBody);
    }
    expect(publicSubscriptionConfirm.id).toBe('public.subscription.confirm');
    expect(publicSubscriptionUnsubscribe.id).toBe('public.subscription.unsubscribe');
    expect(SubscriptionConfirmed.safeParse({ confirmed: true }).success).toBe(true);
    expect(SubscriptionConfirmed.safeParse({ confirmed: false }).success).toBe(false);
    expect(SubscriptionStopped.safeParse({ unsubscribed: true }).success).toBe(true);
  });

  it('a link token is bounded text: not blank, at most 300, no other key', () => {
    expect(LinkTokenBody.safeParse({ token: 'v1.a.b' }).success).toBe(true);
    expect(LinkTokenBody.safeParse({ token: '' }).success).toBe(false);
    expect(LinkTokenBody.safeParse({ token: '   ' }).success).toBe(false);
    expect(LinkTokenBody.safeParse({ token: 'x'.repeat(301) }).success).toBe(false);
    expect(LinkTokenBody.safeParse({ token: 'v1\u0000' }).success).toBe(false);
    expect(LinkTokenBody.safeParse({ token: 'v1.a.b', email: 'a@example.com' }).success).toBe(false);
    expect(LinkTokenBody.safeParse({}).success).toBe(false);
  });

  it('public ids are described as opaque and are UUIDs in form (v8 of the API included)', () => {
    expect(PublicId.description).toMatch(/opaque/i);
    expect(PublicId.safeParse('0c5a3b52-1f0e-8a4b-9c3d-2e1f0a9b8c7d').success).toBe(true);
    expect(PublicId.safeParse('incident-1').success).toBe(false);
    expect(PublicIncident.shape.id).toBe(PublicId);
    expect(PublicMaintenance.shape.id).toBe(PublicId);
    expect(JSON.stringify(z.toJSONSchema(PublicIncident, { io: 'output' }))).toContain('Opaque public id');
  });

  it('the list of the area has every descriptor once', () => {
    expect(new Set(endpoints.map((e) => e.id)).size).toBe(endpoints.length);
    expect(endpoints).toEqual(expect.arrayContaining([publicFeed, publicSubscriptionConfirm, publicSubscriptionUnsubscribe, publicDomain]));
  });
});

describe('public contract (T-295, additive)', () => {
  const base = { state: 'operational', incidents: [], maintenance: [] };

  it('the status answer may carry the page name; an answer without it (an API before T-295) still parses', () => {
    expect(PublicStatus.parse({ ...base, name: 'Acme Status' })).toEqual({ ...base, name: 'Acme Status' });
    const old = PublicStatus.parse(base);
    expect(old).toEqual(base);
    expect('name' in old).toBe(false);
  });

  it('the name is bounded customer text: 1..120, not blank, no NUL or lone surrogate', () => {
    expect(PublicStatus.safeParse({ ...base, name: 'n'.repeat(120) }).success).toBe(true);
    expect(PublicStatus.safeParse({ ...base, name: 'n'.repeat(121) }).success).toBe(false);
    expect(PublicStatus.safeParse({ ...base, name: '' }).success).toBe(false);
    expect(PublicStatus.safeParse({ ...base, name: '   ' }).success).toBe(false);
    expect(PublicStatus.safeParse({ ...base, name: 'a\u0000b' }).success).toBe(false);
    expect(PublicStatus.safeParse({ ...base, name: 'a\uD800' }).success).toBe(false);
    expect(PublicStatus.safeParse({ ...base, name: null }).success).toBe(false);
    expect(PublicStatus.safeParse({ ...base, name: 42 }).success).toBe(false);
    // markup is text like any other: the contract keeps it, the client escapes it
    expect(PublicStatus.parse({ ...base, name: '<script>x</script>' }).name).toBe('<script>x</script>');
    expect(PublicPageName.description).toMatch(/escaped/);
  });

  it('the domain look-up is a public GET without body whose answer is a slug', () => {
    expect(publicDomain).toMatchObject({ id: 'public.domain', method: 'GET', path: '/public/v1/domains/{host}', minRole: null, action: null, audited: false });
    expect(publicDomain.auth).toEqual([{ kind: 'public' }]);
    expect(publicDomain.responses).toEqual([expect.objectContaining({ status: 200, contentType: 'application/json', binary: false })]);
    expect(publicDomain.params).toBe(DomainParams);
    expect(publicDomain.response).toBe(DomainAnswer);
  });

  it('{host} is bounded text (a Host value with port and final dot); the answer is one slug, nothing else is kept', () => {
    expect(DomainParams.safeParse({ host: 'status.acme.com:443' }).success).toBe(true);
    expect(DomainParams.safeParse({ host: 'x'.repeat(MAX_HOST_PARAM) }).success).toBe(true);
    expect(DomainParams.safeParse({ host: 'x'.repeat(MAX_HOST_PARAM + 1) }).success).toBe(false);
    expect(DomainParams.safeParse({ host: '' }).success).toBe(false);
    expect(DomainParams.safeParse({ host: 'a\u0000b.com' }).success).toBe(false);
    expect(DomainParams.safeParse({ host: 'acme.com', page: 'x' }).success).toBe(false);
    expect(DomainAnswer.parse({ page: 'acme', org_id: 'x' })).toEqual({ page: 'acme' });
    expect(DomainAnswer.safeParse({ page: 'Acme Inc' }).success).toBe(false);
    expect(DomainAnswer.safeParse({ page: '018f0000-0000-7000-8000-000000000001' }).success).toBe(false);
    expect(DomainAnswer.safeParse({}).success).toBe(false);
    expect(DomainAnswer.safeParse(null).success).toBe(false);
  });
});

describe('public contract (T-381, additive): Telegram and webhook subscriptions', () => {
  const components: string[] = [];

  it('a telegram request may leave out its value (it is ignored); one that has it still parses, a blank or long one does not', () => {
    expect(SubscribeRequest.parse({ type: 'telegram', component_ids: components })).toEqual({ type: 'telegram', component_ids: [] });
    expect(SubscribeRequest.safeParse({ type: 'telegram', value: '@someone', component_ids: components }).success).toBe(true);
    expect(SubscribeRequest.safeParse({ type: 'telegram', value: '', component_ids: components }).success).toBe(false);
    expect(SubscribeRequest.safeParse({ type: 'telegram', value: 'x'.repeat(201), component_ids: components }).success).toBe(false);
    expect(SubscribeRequest.safeParse({ type: 'telegram', component_ids: components, chat_id: 1 }).success).toBe(false);
  });

  it('email and webhook still need their value; a webhook is a plain http(s) URL without credentials', () => {
    expect(SubscribeRequest.safeParse({ type: 'email', component_ids: components }).success).toBe(false);
    expect(SubscribeRequest.safeParse({ type: 'webhook', component_ids: components }).success).toBe(false);
    expect(SubscribeRequest.safeParse({ type: 'webhook', value: 'https://hooks.example.com/dozor', component_ids: components }).success).toBe(true);
    expect(SubscribeRequest.safeParse({ type: 'webhook', value: 'https://user:pw@hooks.example.com/', component_ids: components }).success).toBe(false);
    expect(SubscribeRequest.safeParse({ type: 'webhook', value: 'ftp://hooks.example.com/', component_ids: components }).success).toBe(false);
  });

  it('the answer may carry an https confirm_url; an answer without it (every API before T-381) still parses', () => {
    expect(SubscribeAccepted.parse({ accepted: true })).toEqual({ accepted: true });
    expect(SubscribeAccepted.parse({ accepted: true, confirm_url: 'https://t.me/dozor_bot?start=abc' })).toEqual({ accepted: true, confirm_url: 'https://t.me/dozor_bot?start=abc' });
    expect(SubscribeAccepted.safeParse({ accepted: true, confirm_url: 'http://t.me/dozor_bot?start=abc' }).success).toBe(false);
    expect(SubscribeAccepted.safeParse({ accepted: true, confirm_url: '' }).success).toBe(false);
  });

  it('the subscribe answer is never stored for an Idempotency-Key replay (it may carry a code)', () => {
    expect(publicSubscribe).toMatchObject({ id: 'public.subscribe', status: 202, storeResponse: false, audited: false });
    expect(publicSubscribe.response).toBe(SubscribeAccepted);
  });
});

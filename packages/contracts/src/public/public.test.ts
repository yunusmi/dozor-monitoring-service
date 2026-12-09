import { z } from 'zod';
import { describe, expect, it } from 'vitest';
import {
  LinkTokenBody,
  PublicId,
  PublicIncident,
  PublicMaintenance,
  SubscriptionConfirmed,
  SubscriptionStopped,
  endpoints,
  publicFeed,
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
    expect(endpoints).toEqual(expect.arrayContaining([publicFeed, publicSubscriptionConfirm, publicSubscriptionUnsubscribe]));
  });
});

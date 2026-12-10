import { describe, expect, it } from 'vitest';
import { ID } from '../test/fixtures';
import { linkOutcome, linkRequestOf, linkRequestOfForm, readSubscribeForm, subscribeFailure } from './subscribe';

const form = (entries: [string, string][]): FormData => {
  const data = new FormData();
  for (const [name, value] of entries) data.append(name, value);
  return data;
};
const failure = (status: number, code: string | null, field: string | null = null) => ({ ok: false as const, status, code, field });

describe('subscribe form', () => {
  const known = [ID.payments, ID.api];

  it('accepts an email and the chosen known components, dropping unknown ids', () => {
    const checked = readSubscribeForm(form([['email', ' ops@club-arena.ru '], ['component', ID.api], ['component', 'nope']]), known);
    expect(checked).toEqual({ form: { email: 'ops@club-arena.ru', componentIds: [ID.api] }, error: null, status: 200 });
  });

  it('refuses a missing or malformed email and an empty component choice', () => {
    expect(readSubscribeForm(form([['component', ID.api]]), known).error).toBe('subscribe.error.emailRequired');
    expect(readSubscribeForm(form([['email', 'ops@'], ['component', ID.api]]), known).error).toBe('subscribe.error.emailInvalid');
    expect(readSubscribeForm(form([['email', `${'a'.repeat(250)}@b.ru`], ['component', ID.api]]), known).error).toBe('subscribe.error.emailInvalid');
    expect(readSubscribeForm(form([['email', 'ops@club-arena.ru']]), known).error).toBe('subscribe.error.componentsRequired');
  });

  it('without a component list: the posted uuid-shaped ids go to the API (at most 100), none posted is a 503, never []', () => {
    const many = Array.from({ length: 120 }, (_, i) => ['component', `0190a000-0000-7000-8000-${String(i).padStart(12, '0')}`] as [string, string]);
    const posted = readSubscribeForm(form([['email', 'ops@club-arena.ru'], ['component', ID.api.toUpperCase()], ['component', 'nope'], ['component', ID.api]]), null);
    expect(posted).toEqual({ form: { email: 'ops@club-arena.ru', componentIds: [ID.api] }, error: null, status: 200 });
    expect(readSubscribeForm(form([['email', 'ops@club-arena.ru'], ...many]), null).form.componentIds).toHaveLength(100);
    const none = readSubscribeForm(form([['email', 'ops@club-arena.ru'], ['component', 'nope']]), null);
    expect(none).toMatchObject({ error: 'subscribe.error.componentsUnavailable', status: 503 });
    // a page without components sends an empty list (nothing to choose)
    expect(readSubscribeForm(form([['email', 'ops@club-arena.ru']]), [])).toMatchObject({ form: { componentIds: [] }, error: null });
  });

  it('maps API refusals to messages and statuses', () => {
    expect(subscribeFailure(failure(400, 'validation_failed', 'body.value'))).toEqual({ key: 'subscribe.error.emailInvalid', status: 400 });
    expect(subscribeFailure(failure(400, 'validation_failed', 'body.component_ids'))).toEqual({ key: 'subscribe.error.componentsChanged', status: 400 });
    expect(subscribeFailure(failure(429, 'rate_limited'))).toEqual({ key: 'subscribe.error.rateLimited', status: 429 });
    expect(subscribeFailure(failure(503, 'unavailable'))).toEqual({ key: 'subscribe.error.unavailable', status: 503 });
    expect(subscribeFailure(failure(422, 'unsupported'))).toEqual({ key: 'subscribe.error.unsupported', status: 422 });
    // T-274: the subscriber cap of a page
    expect(subscribeFailure(failure(409, 'limit_reached'))).toEqual({ key: 'subscribe.error.full', status: 409 });
    expect(subscribeFailure(failure(409, 'conflict'))).toEqual({ key: 'subscribe.error.generic', status: 502 });
    expect(subscribeFailure(failure(404, 'not_found'))).toBe('not_found');
    expect(subscribeFailure(failure(0, null))).toEqual({ key: 'subscribe.error.generic', status: 502 });
  });
});

describe('mail links', () => {
  const url = (query: string): URL => new URL(`https://status.example/acme/subscription${query}`);

  it('reads exactly one of confirm / unsubscribe with a plausible token', () => {
    expect(linkRequestOf(url('?confirm=v1.abc.def'))).toEqual({ action: 'confirm', token: 'v1.abc.def' });
    expect(linkRequestOf(url('?unsubscribe=v1.abc.def&lang=en'))).toEqual({ action: 'unsubscribe', token: 'v1.abc.def' });
    expect(linkRequestOf(url(''))).toBe('broken');
    expect(linkRequestOf(url('?confirm=a&unsubscribe=b'))).toBe('broken');
    expect(linkRequestOf(url('?confirm='))).toBe('broken');
    expect(linkRequestOf(url(`?confirm=${'x'.repeat(301)}`))).toBe('broken');
  });

  it('reads the posted button form', () => {
    expect(linkRequestOfForm(form([['action', 'confirm'], ['token', 'v1.a.b']]))).toEqual({ action: 'confirm', token: 'v1.a.b' });
    expect(linkRequestOfForm(form([['action', 'delete'], ['token', 'v1.a.b']]))).toBe('broken');
    expect(linkRequestOfForm(form([['action', 'unsubscribe']]))).toBe('broken');
  });

  it('maps the API answer to an outcome', () => {
    expect(linkOutcome('confirm', null)).toBe('confirmed');
    expect(linkOutcome('unsubscribe', null)).toBe('unsubscribed');
    expect(linkOutcome('confirm', failure(400, 'token_expired'))).toBe('expired');
    expect(linkOutcome('confirm', failure(400, 'token_invalid'))).toBe('invalid');
    expect(linkOutcome('confirm', failure(404, 'not_found'))).toBe('not_found');
    expect(linkOutcome('confirm', failure(429, 'rate_limited'))).toBe('rate_limited');
    expect(linkOutcome('unsubscribe', failure(0, null))).toBe('error');
  });
});

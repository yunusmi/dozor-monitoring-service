import { CreateChannelRequest, EmailConfig } from '@dozor/contracts/channels';
import { describe, expect, it } from 'vitest';
import {
  configChanged,
  createBody,
  deleteRefusalOf,
  draftOf,
  draftProblems,
  emptyDraft,
  fieldOfServerPath,
  parseTopic,
  patchBody,
  splitAddresses,
  type ChannelDraft,
} from './channels';
import { MAX_EMAIL_ADDRESSES } from './contract';
import { FAKE_CHANNELS } from './fake';
import {
  createHttpAlertingSource,
  parseDeliveryStatsView,
  parseSecretOptions,
  parseTestAllOutcome,
  parseTestOutcome,
  TEST_ALL_TIMEOUT_MS,
  toChannelView,
  type ChannelView,
} from './source';

const byName = (name: string): ChannelView => {
  const c = FAKE_CHANNELS.find((x) => x.name === name);
  if (c === undefined) throw new Error(`no fake channel ${name}`);
  return c;
};
const draft = (type: ChannelDraft['type'], patch: Partial<ChannelDraft> = {}): ChannelDraft => ({ ...emptyDraft(type), name: 'Ops', ...patch });

describe('channel draft: problems per type', () => {
  it('a name is required, trimmed, at most 120 characters', () => {
    expect(draftProblems(draft('push', { name: '   ' })).name).toEqual({ kind: 'required' });
    expect(draftProblems(draft('push', { name: 'x'.repeat(121) })).name).toEqual({ kind: 'tooLong', max: 120 });
    expect(draftProblems(draft('push', { name: 'x'.repeat(120) })).name).toBeUndefined();
    expect(draftProblems(draft('push', { name: 'bad\u0000name' })).name).toEqual({ kind: 'invalid' });
    expect(draftProblems(draft('push'))).toEqual({});
  });

  it('telegram: chat id required (1-64), topic a whole number 1..2^31-1, the bot token a secret NAME', () => {
    expect(draftProblems(draft('telegram')).chatId).toEqual({ kind: 'required' });
    expect(draftProblems(draft('telegram', { chatId: 'x'.repeat(65) })).chatId).toEqual({ kind: 'tooLong', max: 64 });
    const ok = draft('telegram', { chatId: '-100200300' });
    expect(draftProblems(ok)).toEqual({});
    for (const bad of ['0', '-1', '1.5', '2147483648', '1e3', 'abc', '99999999999']) {
      expect(draftProblems({ ...ok, topicId: bad }).topicId, bad).toEqual({ kind: 'topic' });
    }
    expect(draftProblems({ ...ok, topicId: '2147483647' }).topicId).toBeUndefined();
    expect(draftProblems({ ...ok, topicId: ' 4 ' }).topicId).toBeUndefined();
    // a token VALUE pasted where a name belongs is refused (a colon is not in a secret name)
    expect(draftProblems({ ...ok, botToken: '123456:ABCdef' }).botToken).toEqual({ kind: 'secretName' });
    expect(draftProblems({ ...ok, botToken: '-starts-with-dash' }).botToken).toEqual({ kind: 'secretName' });
    expect(draftProblems({ ...ok, botToken: 'x'.repeat(101) }).botToken).toEqual({ kind: 'tooLong', max: 100 });
    expect(draftProblems({ ...ok, botToken: 'tg-bot' }).botToken).toBeUndefined();
  });

  it('email: 1..20 valid addresses, no repeats (case-insensitive), separators are commas, semicolons and white space', () => {
    expect(splitAddresses(' a@x.test,b@x.test;\n c@x.test  ')).toEqual(['a@x.test', 'b@x.test', 'c@x.test']);
    expect(draftProblems(draft('email', { addresses: ' , ' })).addresses).toEqual({ kind: 'required' });
    expect(draftProblems(draft('email', { addresses: 'a@x.test, nope' })).addresses).toEqual({ kind: 'badAddress', address: 'nope' });
    expect(draftProblems(draft('email', { addresses: 'a@x.test, A@X.test' })).addresses).toEqual({ kind: 'duplicate', address: 'A@X.test' });
    const many = (n: number): string => Array.from({ length: n }, (_, i) => `u${i}@x.test`).join('\n');
    expect(draftProblems(draft('email', { addresses: many(MAX_EMAIL_ADDRESSES) })).addresses).toBeUndefined();
    expect(draftProblems(draft('email', { addresses: many(MAX_EMAIL_ADDRESSES + 1) })).addresses).toEqual({ kind: 'tooMany', max: MAX_EMAIL_ADDRESSES });
  });

  it('the address bound is the contract bound', () => {
    const list = (n: number): string[] => Array.from({ length: n }, (_, i) => `u${i}@x.test`);
    expect(EmailConfig('req').safeParse({ addresses: list(MAX_EMAIL_ADDRESSES) }).success).toBe(true);
    expect(EmailConfig('req').safeParse({ addresses: list(MAX_EMAIL_ADDRESSES + 1) }).success).toBe(false);
  });

  it('webhook: a new one needs a plain http(s) URL; the HMAC key is a secret name', () => {
    expect(draftProblems(draft('webhook')).url).toEqual({ kind: 'required' });
    for (const bad of ['hooks.example.test/x', 'ftp://h.example.test/', 'https://user:pw@h.example.test/', 'https://h.example.test/a b', `https://h.example.test/${'a'.repeat(2048)}`]) {
      expect(draftProblems(draft('webhook', { url: bad })).url, bad).toBeDefined();
    }
    expect(draftProblems(draft('webhook', { url: 'https://h.example.test/x?t=1' }))).toEqual({});
    expect(draftProblems(draft('webhook', { url: 'https://h.example.test/x', hmacSecret: 'has space' })).hmacSecret).toEqual({ kind: 'secretName' });
  });

  it('a webhook edit keeps the stored URL while the config is untouched, and asks for it again when the signature changes', () => {
    const hook = byName('Webhook');
    const d = draftOf(hook);
    if (d === null) throw new Error('editable');
    expect(d.url).toBe('');
    expect(d.hmacSecret).toBe('hook-hmac');
    expect(draftProblems(d, hook)).toEqual({});
    expect(draftProblems({ ...d, hmacSecret: '' }, hook).url).toEqual({ kind: 'urlAgain' });
    expect(draftProblems({ ...d, hmacSecret: 'other' }, hook).url).toEqual({ kind: 'urlAgain' });
    expect(draftProblems({ ...d, hmacSecret: 'other', url: 'https://new.example.test/h' }, hook)).toEqual({});
  });
});

describe('request bodies', () => {
  it('create: secrets travel as {secret: name}; empty optionals are left out; the body passes the contract', () => {
    const tg = createBody(draft('telegram', { name: ' Ops ', chatId: ' -100 ', topicId: '4', botToken: ' tg-bot ' }));
    expect(tg).toEqual({ type: 'telegram', name: 'Ops', enabled: true, config: { chat_id: '-100', topic_id: 4, bot_token: { secret: 'tg-bot' } } });
    expect(CreateChannelRequest.safeParse(tg).success).toBe(true);
    expect(createBody(draft('telegram', { chatId: '-100' }))?.config).toEqual({ chat_id: '-100' });
    expect(createBody(draft('webhook', { url: 'https://h.example.test/x', hmacSecret: 'k' }))?.config).toEqual({ url: 'https://h.example.test/x', hmac_secret: { secret: 'k' } });
    expect(createBody(draft('email', { addresses: 'a@x.test\nb@x.test' }))?.config).toEqual({ addresses: ['a@x.test', 'b@x.test'] });
    expect(createBody(draft('push', { enabled: false }))).toEqual({ type: 'push', name: 'Ops', enabled: false, config: {} });
  });

  it('create: a draft with problems has no body', () => {
    expect(createBody(draft('telegram'))).toBeNull();
    expect(createBody(draft('webhook', { url: 'nope' }))).toBeNull();
    expect(createBody(draft('email', { addresses: 'x' }))).toBeNull();
  });

  it('patch: only what changed; the config whole and only when it changed; nothing changed = no request', () => {
    const tg = byName('Telegram alerts');
    const d = draftOf(tg);
    if (d === null) throw new Error('editable');
    expect(patchBody(d, tg)).toEqual({ kind: 'unchanged' });
    expect(patchBody({ ...d, name: 'Renamed' }, tg)).toEqual({ kind: 'body', body: { type: 'telegram', name: 'Renamed' } });
    expect(patchBody({ ...d, enabled: false }, tg)).toEqual({ kind: 'body', body: { type: 'telegram', enabled: false } });
    // the shared bot (token cleared): the whole config is sent without bot_token
    expect(patchBody({ ...d, botToken: '' }, tg)).toEqual({ kind: 'body', body: { type: 'telegram', config: { chat_id: '-100200300', topic_id: 4 } } });
    expect(patchBody({ ...d, chatId: '' }, tg)).toEqual({ kind: 'invalid' });
    expect(patchBody({ ...d, type: 'email' }, tg)).toEqual({ kind: 'invalid' });
  });

  it('patch of a webhook: the name alone never sends the config; a new URL sends the whole config', () => {
    const hook = byName('Webhook');
    const d = draftOf(hook);
    if (d === null) throw new Error('editable');
    expect(patchBody({ ...d, name: 'Hook' }, hook)).toEqual({ kind: 'body', body: { type: 'webhook', name: 'Hook' } });
    expect(patchBody({ ...d, url: 'https://n.example.test/h' }, hook)).toEqual({ kind: 'body', body: { type: 'webhook', config: { url: 'https://n.example.test/h', hmac_secret: { secret: 'hook-hmac' } } } });
    expect(patchBody({ ...d, hmacSecret: '' }, hook)).toEqual({ kind: 'invalid' });
  });

  it('configChanged compares what the config holds, not the text as typed', () => {
    const mail = byName('Email');
    const d = draftOf(mail);
    if (d === null) throw new Error('editable');
    expect(configChanged({ ...d, addresses: ' ops@example.test ;' }, mail)).toBe(false);
    expect(configChanged({ ...d, addresses: 'ops@example.test, b@x.test' }, mail)).toBe(true);
    const tg = byName('Telegram alerts');
    const t = draftOf(tg);
    if (t === null) throw new Error('editable');
    expect(configChanged({ ...t, topicId: ' 4' }, tg)).toBe(false);
    expect(configChanged({ ...t, topicId: '' }, tg)).toBe(true);
  });

  it('a channel of a type this client does not know is not edited', () => {
    const odd = toChannelView({ id: '00000000-0000-4000-8000-000000000009', name: 'Pager', type: 'pager', enabled: true, config: { k: 1 } });
    expect(odd.config).toEqual({ type: 'unknown' });
    expect(draftOf(odd)).toBeNull();
  });

  it('server field paths map to the dialog fields', () => {
    expect(fieldOfServerPath('body.config.bot_token.secret')).toBe('botToken');
    expect(fieldOfServerPath('body.config.hmac_secret.secret')).toBe('hmacSecret');
    expect(fieldOfServerPath('body.config.addresses.3')).toBe('addresses');
    expect(fieldOfServerPath('body.name')).toBe('name');
    expect(fieldOfServerPath('body.type')).toBeNull();
    expect(fieldOfServerPath(undefined)).toBeNull();
  });

  it('parseTopic: undefined for anything that is not a topic', () => {
    expect(parseTopic('')).toBeNull();
    expect(parseTopic('12')).toBe(12);
    expect(parseTopic('0')).toBeUndefined();
    expect(parseTopic('NaN')).toBeUndefined();
    expect(parseTopic('Infinity')).toBeUndefined();
  });
});

describe('channel answers', () => {
  it('the view keeps secret NAMES and the webhook host, never the URL', () => {
    const view = toChannelView({
      id: '00000000-0000-4000-8000-000000000001',
      name: 'W',
      type: 'webhook',
      enabled: true,
      config: { url: 'https://h.example.test/p?s=SECRET', hmac_secret: { secret: 'hook-key' } },
    });
    expect(view.config).toEqual({ type: 'webhook', host: 'h.example.test', hmacSecret: 'hook-key' });
    expect(JSON.stringify(view)).not.toContain('SECRET');
    const tg = toChannelView({ id: '00000000-0000-4000-8000-000000000002', name: 'T', type: 'telegram', enabled: true, config: { chat_id: '-1', topic_id: 0 } });
    expect(tg.config).toEqual({ type: 'telegram', chatId: '-1', topicId: null, botToken: null });
  });

  it('test answers: ok with an optional sentence; anything else is an error', () => {
    expect(parseTestOutcome({ ok: true })).toEqual({ ok: true, error: null });
    expect(parseTestOutcome({ ok: false, error: 'the webhook did not answer' })).toEqual({ ok: false, error: 'the webhook did not answer' });
    expect(parseTestOutcome({ ok: false, error: null })).toEqual({ ok: false, error: null });
    expect(() => parseTestOutcome({ ok: 'yes' })).toThrow();
    expect(() => parseTestOutcome(null)).toThrow();
  });

  it('secret options: password and token only, sorted; unreadable rows skipped; not a list is an error', () => {
    const row = (name: string, type: string) => ({ id: '00000000-0000-4000-8000-000000000001', name, type, used_by: [], value_env_ids: [null], updated_at: '2026-12-01T00:00:00Z' });
    expect(parseSecretOptions([row('b', 'token'), row('a', 'password'), row('c', 'login'), row('d', 'ca_cert'), { name: 5 }])).toEqual([
      { name: 'a', type: 'password' },
      { name: 'b', type: 'token' },
    ]);
    expect(() => parseSecretOptions({})).toThrow();
  });

  it('HTTP: create is a POST with the action key, change a PATCH, delete a DELETE, tests POSTs, counters and secrets GETs', async () => {
    const calls: { method: string; path: string; body: unknown; key?: string; timeoutMs?: number; parsed?: unknown }[] = [];
    const api = {
      newIdempotencyKey: () => 'fresh-key-123',
      request: (o: { method?: string; path: string; query?: unknown; body?: unknown; idempotencyKey?: string; timeoutMs?: number; parse: (raw: unknown) => unknown }) => {
        const call = { method: o.method ?? 'GET', path: o.path, body: o.body, ...(o.query === undefined ? {} : { query: o.query }), ...(o.idempotencyKey === undefined ? {} : { key: o.idempotencyKey }), ...(o.timeoutMs === undefined ? {} : { timeoutMs: o.timeoutMs }) };
        calls.push(call);
        // a 204 reaches parse as undefined (client.ts); the delete must take it
        return Promise.resolve(o.method === 'DELETE' ? o.parse(undefined) : undefined);
      },
    };
    const source = createHttpAlertingSource(api as never);
    const signal = new AbortController().signal;
    void source.createChannel({ type: 'push', name: 'P', enabled: true, config: {} }, 'action-key-1');
    void source.updateChannel('id/1', { type: 'push', name: 'Q' });
    void source.testChannel('c1');
    void source.testChannel('mail/1', 'critical');
    void source.listSecretOptions(signal);
    const remove = source.deleteChannel;
    if (remove === undefined) throw new Error('the HTTP source deletes since T-345');
    await expect(remove('id/2')).resolves.toBeUndefined();
    void source.testAllChannels();
    void source.getDeliveryStats(signal);
    expect(calls).toEqual([
      { method: 'POST', path: '/channels', body: { type: 'push', name: 'P', enabled: true, config: {} }, key: 'action-key-1' },
      { method: 'PATCH', path: '/channels/id%2F1', body: { type: 'push', name: 'Q' } },
      { method: 'POST', path: '/channels/c1/test', body: undefined, key: 'fresh-key-123' },
      { method: 'POST', path: '/channels/mail%2F1/test', query: { event: 'critical' }, body: undefined, key: 'fresh-key-123' },
      { method: 'GET', path: '/secrets', body: undefined },
      { method: 'DELETE', path: '/channels/id%2F2', body: undefined },
      { method: 'POST', path: '/channels/test', body: undefined, key: 'fresh-key-123', timeoutMs: TEST_ALL_TIMEOUT_MS },
      { method: 'GET', path: '/channels/delivery-stats', body: undefined },
    ]);
    // the web waits longer than the server's own deadline of the test of every channel (5 rounds of 10 s, and the slot's 1 s)
    expect(TEST_ALL_TIMEOUT_MS).toBeGreaterThan(51_000);
  });
});

describe('delivery counters and the test of every channel: answers', () => {
  const C1 = '00000000-0000-4000-8000-000000000001';
  const C2 = '00000000-0000-4000-8000-00000000000A';
  const stats = { window_hours: 24, since: '2026-12-02T09:00:00Z', truncated: true, totals: { queued: 3, expired: 2, errors: 1 }, channels: [{ channel_id: C1, queued: 1, expired: 0, errors: 1 }, { channel_id: C2, queued: 0, expired: 2, errors: 0 }] };

  it('counters: per channel by id in lower case, the totals and the window; an unknown field of a newer server is ignored', () => {
    const view = parseDeliveryStatsView({ ...stats, extra: 1 });
    expect(view).toEqual({ windowHours: 24, truncated: true, totals: { queued: 3, expired: 2, errors: 1 }, byChannel: new Map([[C1, { queued: 1, expired: 0, errors: 1 }], [C2.toLowerCase(), { queued: 0, expired: 2, errors: 0 }]]) });
  });

  it('counters: a negative, fractional or missing number, or no list, is an error (never shown as a number)', () => {
    for (const bad of [-1, 1.5, '1', null]) {
      expect(() => parseDeliveryStatsView({ ...stats, totals: { ...stats.totals, queued: bad } }), JSON.stringify(bad)).toThrow(TypeError);
      expect(() => parseDeliveryStatsView({ ...stats, channels: [{ channel_id: C1, queued: 0, expired: bad, errors: 0 }] }), JSON.stringify(bad)).toThrow(TypeError);
    }
    expect(() => parseDeliveryStatsView({ ...stats, channels: undefined })).toThrow(TypeError);
    expect(() => parseDeliveryStatsView({ ...stats, window_hours: 0 })).toThrow(TypeError);
  });

  it('test of every channel: one result per channel with the sentence or null; not_tested kept; malformed is an error', () => {
    expect(parseTestAllOutcome({ results: [{ channel_id: C1, ok: true }, { channel_id: C2, ok: false, error: 'the webhook did not answer' }, { channel_id: C1, ok: false, error: '' }], not_tested: 2 })).toEqual({
      results: [
        { channelId: C1, ok: true, error: null },
        { channelId: C2, ok: false, error: 'the webhook did not answer' },
        { channelId: C1, ok: false, error: null },
      ],
      notTested: 2,
    });
    expect(() => parseTestAllOutcome({ results: [{ channel_id: 5, ok: true }], not_tested: 0 })).toThrow(TypeError);
    expect(() => parseTestAllOutcome({ results: [{ channel_id: C1, ok: 'yes' }], not_tested: 0 })).toThrow(TypeError);
    expect(() => parseTestAllOutcome({ results: [], not_tested: 1.5 })).toThrow(TypeError);
    expect(() => parseTestAllOutcome({ results: [], not_tested: -1 })).toThrow(TypeError);
    expect(() => parseTestAllOutcome([])).toThrow(TypeError);
  });
});

describe('the refusal of a channel deletion (API policiesRefusal / routesRefusal, T-453)', () => {
  const P = (names: string): string => `escalation policies send to this channel: ${names}; remove it from their steps first`;
  const R = (events: string): string => `the routing sends these events to this channel: ${events}; change the routing first`;

  it('reads the policy names (as the server quoted them) and how many more there are', () => {
    expect(deleteRefusalOf(P('"Night"'), 'escalation_policies')).toEqual({ kind: 'policies', names: '"Night"', more: 0 });
    expect(deleteRefusalOf(P('"P0", "P1", "P2", "P3", "P4" and 3 more'), 'escalation_policies')).toEqual({ kind: 'policies', names: '"P0", "P1", "P2", "P3", "P4"', more: 3 });
    // a name that itself ends like the tail is still one quoted name
    expect(deleteRefusalOf(P('"a" and 3 more"'), undefined)).toEqual({ kind: 'policies', names: '"a" and 3 more"', more: 0 });
  });

  it('reads the events when every one is known', () => {
    expect(deleteRefusalOf(R('critical, warning'), 'routes')).toEqual({ kind: 'routes', events: ['critical', 'warning'] });
    // an event of a newer server: the kind by the field, no list
    expect(deleteRefusalOf(R('critical, sms_storm'), 'routes')).toEqual({ kind: 'routes', events: [] });
  });

  it('a sentence it cannot read keeps the kind of the field without names; neither: other', () => {
    expect(deleteRefusalOf('policies still use it', 'escalation_policies')).toEqual({ kind: 'policies', names: '', more: 0 });
    expect(deleteRefusalOf(P('Night'), 'escalation_policies')).toEqual({ kind: 'policies', names: '', more: 0 });
    expect(deleteRefusalOf('', 'routes')).toEqual({ kind: 'routes', events: [] });
    expect(deleteRefusalOf('something else', undefined)).toEqual({ kind: 'other' });
    expect(deleteRefusalOf(P(''), undefined)).toEqual({ kind: 'other' });
    // unbounded input is not read
    expect(deleteRefusalOf(P(`"${'x'.repeat(3000)}"`), undefined)).toEqual({ kind: 'other' });
  });
});

import { describe, expect, it } from 'vitest';
import { Channel, channelsList } from '@dozor/contracts/channels';
import { list } from '@dozor/contracts/common';
import { agentNotices, channelNotices, createHttpNoticeSource, INTERIM_NOTICE_PARAMS, MAX_CHANNELS, MAX_TELEGRAM_PROBLEMS, noChannelNotice, readChannels, readTelegramProblems, secretNotices, type AgentSignal, type ChannelProblemSignal, type SecretSignal } from './notices';

const NOW = Date.parse('2026-12-03T12:00:00Z');
const MIN = 60_000;
const DAY = 86_400_000;
const agent = (name: string, over: Partial<AgentSignal> = {}): AgentSignal => ({ id: name, name, envIds: ['prod'], lastSeenAt: new Date(NOW - 14 * MIN).toISOString(), status: 'offline', ...over });
const secret = (name: string, inMs: number | null, usedBy = 1): SecretSignal => ({ id: name, name, caExpiresAt: inMs === null ? null : new Date(NOW + inMs).toISOString(), usedBy });

describe('agentNotices', () => {
  it('offline agents of the environment in view, longest outage first, capped, the rest counted', () => {
    const agents = [agent('a', { lastSeenAt: new Date(NOW - 5 * MIN).toISOString() }), agent('b', { lastSeenAt: new Date(NOW - 50 * MIN).toISOString() }), agent('c', { envIds: ['stage'] }), agent('d')];
    const out = agentNotices(agents, 'prod', NOW, 2);
    expect(out.shown).toEqual([{ kind: 'agent', name: 'b', minutes: 50, checks: null }, { kind: 'agent', name: 'd', minutes: 14, checks: null }]);
    expect(out.more).toBe(1);
    // every environment: the agent of staging counts too
    expect(agentNotices(agents, null, NOW, 10).shown).toHaveLength(4);
  });

  it('online, unknown status, never connected and an unreadable time are no outage', () => {
    const agents = [agent('on', { status: 'online' }), agent('odd', { status: 'unknown' }), agent('new', { lastSeenAt: null }), agent('bad', { lastSeenAt: 'yesterday' })];
    expect(agentNotices(agents, 'prod', NOW, 10)).toEqual({ shown: [], more: 0 });
  });

  it('a clock behind the agent is 0 minutes, never negative; a cap of 0 or below shows none and counts all', () => {
    const ahead = agent('x', { lastSeenAt: new Date(NOW + 5 * MIN).toISOString() });
    expect(agentNotices([ahead], 'prod', NOW, 3).shown[0]?.minutes).toBe(0);
    expect(agentNotices([ahead], 'prod', NOW, 0)).toEqual({ shown: [], more: 1 });
    expect(agentNotices([ahead], 'prod', NOW, -1)).toEqual({ shown: [], more: 1 });
    expect(agentNotices([ahead], 'prod', NOW, Number.NaN)).toEqual({ shown: [], more: 1 });
  });
});

describe('secretNotices', () => {
  it('within the window (the boundary included) or expired, soonest first; days are whole days, at least 1 while valid', () => {
    const out = secretNotices([secret('far', 30 * DAY + 1), secret('edge', 30 * DAY), secret('soon', 20.5 * DAY, 2), secret('hour', 3_600_000), secret('gone', -DAY, 0), secret('none', null)], NOW, 30);
    expect(out).toEqual([
      { kind: 'secret', name: 'gone', days: 0, checks: 0 },
      { kind: 'secret', name: 'hour', days: 1, checks: 1 },
      { kind: 'secret', name: 'soon', days: 20, checks: 2 },
      { kind: 'secret', name: 'edge', days: 30, checks: 1 },
    ]);
  });

  it('the window of the screens is 14 days, like the SSL warning (T-343, T-368): 14 days shown, a minute later not', () => {
    expect(INTERIM_NOTICE_PARAMS.secretWithinDays).toBe(14);
    const out = secretNotices([secret('later', 14 * DAY + MIN), secret('edge', 14 * DAY), secret('ten', 10 * DAY)], NOW, INTERIM_NOTICE_PARAMS.secretWithinDays);
    expect(out.map((n) => [n.name, n.days])).toEqual([['ten', 10], ['edge', 14]]);
  });

  it('exactly now is expired; an unreadable date or a window that is not a number shows nothing', () => {
    expect(secretNotices([secret('now', 0)], NOW, 30)[0]?.days).toBe(0);
    expect(secretNotices([{ id: 'x', name: 'x', caExpiresAt: 'soon', usedBy: 1 }], NOW, 30)).toEqual([]);
    expect(secretNotices([secret('soon', DAY)], NOW, Number.NaN)).toEqual([]);
  });
});

describe('channelNotices', () => {
  const problem = (channelId: string, over: Partial<ChannelProblemSignal> = {}): ChannelProblemSignal => ({ channelId, name: `n-${channelId}`, problem: 'bot_removed', queued: 3, expiresInMin: 60, ...over });

  it('every channel the API lists, in its order (oldest problem first), capped, the rest counted', () => {
    const out = channelNotices([problem('b', { queued: 0, expiresInMin: null }), problem('a', { problem: 'no_rights' }), problem('c')], 2);
    expect(out.shown).toEqual([
      { kind: 'channel', channelId: 'b', name: 'n-b', problem: 'bot_removed', queued: 0, minutes: null },
      { kind: 'channel', channelId: 'a', name: 'n-a', problem: 'no_rights', queued: 3, minutes: 60 },
    ]);
    expect(out.more).toBe(1);
  });

  it('nothing listed is nothing to show; a channel listed twice is one banner; a cap of 0, below or not a number shows none and counts all', () => {
    expect(channelNotices([], 3)).toEqual({ shown: [], more: 0 });
    expect(channelNotices([problem('a'), problem('a', { queued: 9 })], 3).shown).toEqual([{ kind: 'channel', channelId: 'a', name: 'n-a', problem: 'bot_removed', queued: 3, minutes: 60 }]);
    expect(channelNotices([problem('a'), problem('b')], 0)).toEqual({ shown: [], more: 2 });
    expect(channelNotices([problem('a')], -1)).toEqual({ shown: [], more: 1 });
    expect(channelNotices([problem('a')], Number.NaN)).toEqual({ shown: [], more: 1 });
    expect(channelNotices([problem('a'), problem('b')], 1.9).shown).toHaveLength(1);
  });
});

describe('readTelegramProblems (GET /telegram/problems, read by hand)', () => {
  const ID = '00000000-0000-4000-8000-00000000000a';
  const item = (over: Record<string, unknown> = {}): Record<string, unknown> => ({ channel_id: ID, name: 'Дежурные', problem: 'bot_removed', since: '2026-12-14T10:00:00Z', queued: 3, expires_in_min: 60, ...over });

  it('reads the fields of the banner; nothing else (no chat id or token) is kept', () => {
    expect(readTelegramProblems({ items: [item({ chat_id: '-100123', bot_token: 'x' })] })).toEqual([{ channelId: ID, name: 'Дежурные', problem: 'bot_removed', queued: 3, expiresInMin: 60 }]);
    expect(readTelegramProblems({ items: [item({ queued: 0, expires_in_min: null })] })).toEqual([{ channelId: ID, name: 'Дежурные', problem: 'bot_removed', queued: 0, expiresInMin: null }]);
    expect(readTelegramProblems({ items: [] })).toEqual([]);
  });

  it('a problem kind of a newer server is kept (the banner gives a general reason); a name is trimmed and cut to the contract', () => {
    expect(readTelegramProblems({ items: [item({ problem: 'flood_wait' })] })[0]?.problem).toBe('flood_wait');
    expect(readTelegramProblems({ items: [item({ name: `  ${'x'.repeat(200)}  ` })] })[0]?.name).toBe('x'.repeat(120));
  });

  it.each([
    ['no object', null],
    ['a channel id that is not a UUID', item({ channel_id: '1; drop' })],
    ['no name', item({ name: undefined })],
    ['a blank name', item({ name: '   ' })],
    ['no problem', item({ problem: undefined })],
    ['an empty problem', item({ problem: '' })],
    ['a problem too long', item({ problem: 'p'.repeat(65) })],
    ['a queue that is not a count', item({ queued: '3' })],
    ['a negative queue', item({ queued: -1 })],
    ['a fractional queue', item({ queued: 1.5 })],
    ['a queue of NaN', item({ queued: Number.NaN })],
    ['an expiry missing (not null)', item({ expires_in_min: undefined })],
    ['a negative expiry', item({ expires_in_min: -5 })],
    ['an expiry of Infinity', item({ expires_in_min: Number.POSITIVE_INFINITY })],
  ])('an item with %s is skipped, never shown half-read; the others stay', (_what, bad) => {
    const out = readTelegramProblems({ items: [bad, item({ channel_id: '00000000-0000-4000-8000-00000000000b' })] });
    expect(out.map((p) => p.channelId)).toEqual(['00000000-0000-4000-8000-00000000000b']);
  });

  it('an answer that is not a page is an error; a page longer than the API answers is cut', () => {
    for (const raw of [null, [], {}, { items: null }, { items: {} }, 'items']) expect(() => readTelegramProblems(raw)).toThrow(TypeError);
    const many = Array.from({ length: MAX_TELEGRAM_PROBLEMS + 50 }, () => item());
    expect(readTelegramProblems({ items: many })).toHaveLength(MAX_TELEGRAM_PROBLEMS);
  });
});

describe('the HTTP source of the signals', () => {
  it('reads GET /telegram/problems; an answer that is not a page is an error', async () => {
    const ID = '00000000-0000-4000-8000-000000000001';
    let answer: unknown = { items: [{ channel_id: ID, name: 'ops', problem: 'no_rights', since: '2026-12-14T10:00:00Z', queued: 1, expires_in_min: 7 }] };
    const paths: string[] = [];
    const api = { request: (o: { path: string; parse: (r: unknown) => unknown }) => { paths.push(o.path); return Promise.resolve().then(() => o.parse(answer)); } };
    const source = createHttpNoticeSource(api as never);
    const signal = new AbortController().signal;
    expect(await source.telegram(signal)).toEqual([{ channelId: ID, name: 'ops', problem: 'no_rights', queued: 1, expiresInMin: 7 }]);
    expect(paths).toEqual(['/telegram/problems']);
    answer = [];
    await expect(source.telegram(signal)).rejects.toThrow(TypeError);
  });

  const ID = '00000000-0000-4000-8000-000000000001';
  it('reads GET /agents and GET /secrets of the contract; an answer that does not match is an error', async () => {
    const answers: Record<string, unknown> = {
      '/agents': [{ id: ID, name: 'dev-box', version: null, env_ids: [ID], last_seen_at: '2026-12-03T11:46:00Z', ip: null, status: 'offline' }],
      '/secrets': [{ id: ID, name: 'yc-root-ca', type: 'ca_cert', used_by: [ID, ID], value_env_ids: [null], ca_expires_at: '2026-12-23T12:00:00Z', updated_at: '2026-12-01T00:00:00Z' }, { id: ID, name: 'pw', type: 'password', used_by: [], value_env_ids: [null], updated_at: '2026-12-01T00:00:00Z' }],
    };
    const paths: string[] = [];
    // like the client: a parse error is a rejected request, not a throw of the call
    const api = { request: (o: { path: string; parse: (r: unknown) => unknown }) => { paths.push(o.path); return Promise.resolve().then(() => o.parse(answers[o.path])); } };
    const source = createHttpNoticeSource(api as never);
    const signal = new AbortController().signal;
    expect(await source.agents(signal)).toEqual([{ id: ID, name: 'dev-box', envIds: [ID], lastSeenAt: '2026-12-03T11:46:00Z', status: 'offline' }]);
    expect(await source.secrets(signal)).toEqual([{ id: ID, name: 'yc-root-ca', caExpiresAt: '2026-12-23T12:00:00Z', usedBy: 2 }, { id: ID, name: 'pw', caExpiresAt: null, usedBy: 0 }]);
    expect(paths).toEqual(['/agents', '/secrets']);
    answers['/agents'] = { items: [] };
    answers['/secrets'] = [{ id: ID }];
    await expect(source.agents(signal)).rejects.toThrow(TypeError);
    await expect(source.secrets(signal)).rejects.toThrow(TypeError);
  });
});

// T-375 D10: BUSINESS_LOGIC 13, «нет каналов → предупреждение "о сбое никто не узнает"».
describe('GET /channels -> the no-channel warning', () => {
  const CID = '00000000-0000-4000-8000-0000000000c1';
  const email = (enabled: boolean) => ({ id: CID, type: 'email', name: 'ops', enabled, config: { addresses: ['ops@example.com'] }, created_at: '2026-12-01T00:00:00Z' });

  it('the fixtures are contract answers (the reader is tested on what the server sends)', () => {
    expect(list(Channel, MAX_CHANNELS).safeParse([email(true), email(false)]).success).toBe(true);
    expect(list(Channel, MAX_CHANNELS).safeParse(Array.from({ length: MAX_CHANNELS + 1 }, () => email(true))).success).toBe(false);
    expect([channelsList.method, channelsList.path]).toEqual(['GET', '/api/v1/channels']);
  });

  it('counts the channels and those not said to be off', () => {
    expect(readChannels([])).toEqual({ total: 0, enabled: 0 });
    expect(readChannels([email(false), email(false)])).toEqual({ total: 2, enabled: 0 });
    expect(readChannels([email(false), email(true)])).toEqual({ total: 2, enabled: 1 });
  });

  it('a row that does not say `enabled: false` counts as enabled: a doubt never becomes "nobody learns"', () => {
    expect(readChannels([{ id: CID }, null, 'x', { enabled: 'false' }, { enabled: 0 }])).toEqual({ total: 5, enabled: 5 });
    expect(noChannelNotice(readChannels([email(false), { id: CID }]))).toBeNull();
  });

  it('an answer that is not a list, or longer than the contract, is an error', () => {
    expect(() => readChannels({ items: [] })).toThrow(TypeError);
    expect(() => readChannels(null)).toThrow(TypeError);
    expect(() => readChannels(Array.from({ length: MAX_CHANNELS + 1 }, () => email(false)))).toThrow(TypeError);
    expect(readChannels(Array.from({ length: MAX_CHANNELS }, () => email(false)))).toEqual({ total: MAX_CHANNELS, enabled: 0 });
  });

  it('the warning: none enabled (with or without channels); never on a count that is not one', () => {
    expect(noChannelNotice({ total: 0, enabled: 0 })).toEqual({ kind: 'nochannel', total: 0 });
    expect(noChannelNotice({ total: 4, enabled: 0 })).toEqual({ kind: 'nochannel', total: 4 });
    expect(noChannelNotice({ total: 4, enabled: 1 })).toBeNull();
    for (const bad of [{ total: Number.NaN, enabled: 0 }, { total: 1, enabled: Number.NaN }, { total: -1, enabled: 0 }, { total: 0, enabled: -1 }, { total: 1.5, enabled: 0 }, { total: 1, enabled: 2 }, { total: Infinity, enabled: 0 }]) {
      expect(noChannelNotice(bad), JSON.stringify(bad)).toBeNull();
    }
  });

  it('the HTTP source reads GET /channels with no query', async () => {
    const calls: { path: string; query?: unknown }[] = [];
    let answer: unknown = [email(false)];
    const api = { request: (o: { path: string; query?: unknown; parse: (r: unknown) => unknown }) => { calls.push({ path: o.path, query: o.query }); return Promise.resolve().then(() => o.parse(answer)); } };
    const source = createHttpNoticeSource(api as never);
    expect(await source.channels(new AbortController().signal)).toEqual({ total: 1, enabled: 0 });
    expect(calls).toEqual([{ path: '/channels', query: undefined }]);
    answer = { items: [] };
    await expect(source.channels(new AbortController().signal)).rejects.toThrow(TypeError);
  });
});

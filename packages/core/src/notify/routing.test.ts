import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { combineRouting, hasNoEnabledChannel, routeByMatrix, routeByPolicyStep, validateRoutingStrategy } from './index.ts';
import type { Channel, ChannelRef, NotifyEvent, PolicyTarget, RouteRow, RoutingSources, RoutingStrategy } from './index.ts';

const c = (id: string, type: Channel['type'], enabled = true): Channel => ({ id, type, enabled });
const channels: Channel[] = [c('c1', 'telegram'), c('c2', 'email', false), c('c3', 'push')];
const GARBAGE: readonly unknown[] = [null, undefined, Number.NaN, 7, 'x', '', true, [], {}, [null]];
const list = (...v: unknown[]): Channel[] => v as Channel[];
const routes = (...ids: unknown[]): RouteRow[] => ids.map((channelId) => ({ event: 'critical', channelId })) as RouteRow[];
const ref = (type: ChannelRef['type'], channelId?: string): ChannelRef => (channelId === undefined ? { type } : { type, channelId });
const matrix = (ch: readonly Channel[], ...ids: unknown[]) => routeByMatrix('critical', routes(...ids), ch);

describe('N2: duplicate and broken channel rows never throw', () => {
  it('identical rows collapse into one, silently', () => {
    const r = matrix([...channels, c('c1', 'telegram'), c('c1', 'telegram')], 'c1', 'c3');
    assert.deepEqual(r, { channels: [ref('telegram', 'c1'), ref('push', 'c3')], disabledChannelIds: [], unknownChannelIds: [], problems: [] });
  });
  it('conflicting rows are left out and reported, the rest is routed', () => {
    const conflicts = [
      [...channels, c('c1', 'email')],
      [...channels, c('c1', 'telegram', false)],
      [c('c1', 'email', false), ...channels, c('c1', 'telegram'), c('c1', 'email', false)],
      [...channels, c('c1', 'telegram'), c('c1', 'push'), c('c1', 'push')],
      list(...channels, { id: 'c1', type: 'sms', enabled: true }),
      list({ id: 'c1', type: 'telegram', enabled: 'true' }, ...channels),
    ];
    for (const ch of conflicts) {
      const problems = [{ code: 'channel.conflicting', channelId: 'c1' }];
      assert.deepEqual(matrix(ch, 'c1', 'c3', 'c2', 'zz'), { channels: [ref('push', 'c3')], disabledChannelIds: ['c2'], unknownChannelIds: ['zz'], problems });
      const step = routeByPolicyStep([{ type: 'channel', id: 'c1' }, { type: 'channel', id: 'c3' }], ch);
      assert.deepEqual(step, { channels: [ref('push', 'c3')], disabledChannelIds: [], unknownChannelIds: [], problems });
      const all = combineRouting({ matrix: [ref('telegram', 'c1'), ref('push', 'c3')] }, { kind: 'union' }, ch);
      assert.deepEqual(all, { status: 'ok', channels: [ref('push', 'c3')], rejected: [ref('telegram', 'c1')], problems });
    }
  });
  it('malformed rows are left out and reported', () => {
    for (const row of GARBAGE) {
      const r = matrix(list(row, ...channels, row), 'c1');
      assert.deepEqual([r.channels, r.problems], [[ref('telegram', 'c1')], [{ code: 'channel.malformed', channelId: null }]], String(row));
    }
    for (const row of [{ id: 'q', type: 'sms', enabled: true }, { id: 'q', type: 'push', enabled: 'false' }, { id: 'q', type: 'push' }, { id: 'q' }]) {
      const r = matrix(list(...channels, row, row), 'q', 'c1');
      assert.deepEqual(r, { channels: [ref('telegram', 'c1')], disabledChannelIds: [], unknownChannelIds: [], problems: [{ code: 'channel.malformed', channelId: 'q' }] });
    }
    for (const id of ['', 5, null, undefined]) {
      assert.deepEqual(matrix(list(...channels, { id, type: 'push', enabled: true }), 'c1').problems, [{ code: 'channel.malformed', channelId: null }]);
    }
    for (const ch of [null, undefined, 7, {}, 'x']) {
      assert.deepEqual(matrix(ch as unknown as Channel[], 'c1').unknownChannelIds, ['c1']);
      assert.equal(hasNoEnabledChannel(ch as unknown as Channel[]), true);
    }
  });
  it('every bad row is reported once, in the order of the rows', () => {
    const r = matrix(list(null, c('a', 'push'), c('a', 'email'), { id: 'b' }, null), 'a');
    assert.deepEqual(r.problems, [{ code: 'channel.malformed', channelId: null }, { code: 'channel.conflicting', channelId: 'a' }, { code: 'channel.malformed', channelId: 'b' }]);
  });
  it('only usable rows count as an enabled channel', () => {
    assert.equal(hasNoEnabledChannel([c('a', 'push'), c('a', 'email')]), true);
    assert.equal(hasNoEnabledChannel([c('a', 'push'), c('a', 'push')]), false);
    assert.equal(hasNoEnabledChannel(list({ id: 'a', type: 'push', enabled: 'yes' })), true);
    const r = combineRouting({}, { kind: 'union' }, [c('a', 'push'), c('a', 'email')]);
    assert.deepEqual(r, { status: 'no_channel', reason: 'no_enabled_channel', rejected: [], problems: [{ code: 'channel.conflicting', channelId: 'a' }] });
  });
  it('routes and targets that cannot be read are reported, the rest is routed', () => {
    for (const row of [...GARBAGE, { event: 'critical' }, { event: 'critical', channelId: '' }, { event: 'critical', channelId: 4 }, { event: 'nope', channelId: 'c3' }]) {
      const r = routeByMatrix('critical', [row, ...routes('c1'), row] as RouteRow[], channels);
      assert.deepEqual([r.channels, r.unknownChannelIds, r.problems], [[ref('telegram', 'c1')], [], [{ code: 'route.malformed' }]], JSON.stringify(row));
    }
    for (const t of [...GARBAGE, { type: 'channel' }, { type: 'channel', id: '' }, { type: 'group', id: 'c3' }]) {
      const r = routeByPolicyStep([t, { type: 'channel', id: 'c1' }] as PolicyTarget[], channels);
      assert.deepEqual([r.channels, r.problems], [[ref('telegram', 'c1')], [{ code: 'route.malformed' }]], JSON.stringify(t));
    }
    const people = routeByPolicyStep([{ type: 'user', id: 'u' }, { type: 'schedule', id: 's' }], channels);
    assert.deepEqual(people, { channels: [], disabledChannelIds: [], unknownChannelIds: [], problems: [] });
    assert.deepEqual(routeByMatrix('warning', [...routes('c1'), { event: 'warning', channelId: 'c3' }], channels).channels, [ref('push', 'c3')]);
    for (const v of [null, undefined, 7, {}]) {
      assert.deepEqual(routeByMatrix('critical', v as unknown as RouteRow[], channels).channels, []);
      assert.deepEqual(routeByPolicyStep(v as unknown as PolicyTarget[], channels).channels, []);
    }
  });
  it('an unknown event selects nothing and is reported', () => {
    for (const e of ['nope', undefined, null, 'toString']) {
      const r = routeByMatrix(e as unknown as NotifyEvent, [{ event: e, channelId: 'c1' }] as unknown as RouteRow[], channels);
      assert.deepEqual([r.channels, r.problems.at(-1)], [[], { code: 'routing.unknown_event' }]);
    }
  });
});

describe('combining sources', () => {
  const m = [ref('telegram', 'c1'), ref('push', 'c3')];
  const personal = [ref('push'), ref('email')];
  const run = (sources: RoutingSources, strategy: unknown, ch: readonly Channel[] = channels) => combineRouting(sources, strategy as RoutingStrategy, ch);

  it('priority looks at usable channels: a source with only disabled or missing ones does not win', () => {
    const stale = [ref('email', 'c2'), ref('push', 'gone'), ref('email', 'c1')];
    assert.deepEqual(run({ matrix: stale, personal }, { kind: 'priority', order: ['matrix', 'step', 'personal'] }), { status: 'ok', channels: personal, rejected: stale, problems: [] });
    // one usable channel is enough to win
    assert.deepEqual(run({ matrix: [...stale, m[0] ?? ref('push')], personal }, { kind: 'priority', order: ['matrix', 'personal'] }), { status: 'ok', channels: [m[0]], rejected: stale, problems: [] });
    assert.deepEqual(run({ matrix: stale }, { kind: 'priority', order: ['matrix', 'personal'] }), { status: 'no_channel', reason: 'nothing_selected', rejected: stale, problems: [] });
    const conflicting = run({ matrix: m, personal }, { kind: 'priority', order: ['matrix', 'personal'] }, [c('c1', 'telegram'), c('c1', 'push'), c('c3', 'push', false)]);
    assert.equal(conflicting.status === 'ok' && conflicting.channels.length, 2);
    // a source that is not listed is not used
    assert.equal(run({ matrix: stale, personal }, { kind: 'priority', order: ['matrix'] }).status, 'no_channel');
  });
  it('intersection: an unusable concrete channel does not push out the personal ref', () => {
    assert.deepEqual(run({ matrix: [ref('email', 'c2')], personal: [ref('email')] }, { kind: 'intersection' }), { status: 'ok', channels: [ref('email')], rejected: [ref('email', 'c2')], problems: [] });
    assert.deepEqual(run({ matrix: [ref('push', 'c3')], personal: [ref('push')] }, { kind: 'intersection' }), { status: 'ok', channels: [ref('push', 'c3')], rejected: [], problems: [] });
  });
  it('a broken strategy falls back to union and is reported, never thrown', () => {
    const union = run({ matrix: m, personal }, { kind: 'union' });
    for (const s of [...GARBAGE, { kind: 'bogus' }, { kind: 'priority' }, { kind: 'priority', order: 'matrix' }, { kind: 'priority', order: [] }]) {
      assert.deepEqual(run({ matrix: m, personal }, s), { ...union, problems: [{ code: 'routing.unknown_strategy' }] }, JSON.stringify(s));
    }
    for (const s of [{ kind: 'only', source: 'bogus' }, { kind: 'only' }, { kind: 'priority', order: ['bogus', null] }]) {
      assert.deepEqual(run({ matrix: m, personal }, s), { ...union, problems: [{ code: 'routing.unknown_source' }] }, JSON.stringify(s));
    }
    // the known sources of an order still count
    assert.deepEqual(run({ matrix: m, personal }, { kind: 'priority', order: ['bogus', 'personal', 'matrix'] }), { status: 'ok', channels: personal, rejected: [], problems: [{ code: 'routing.unknown_source' }] });
    assert.deepEqual(run({ matrix: m, personal }, { kind: 'only', source: 'matrix' }), { status: 'ok', channels: m, rejected: [], problems: [] });
  });
  it('a strategy is checked strictly before saving', () => {
    const check = (s: unknown) => validateRoutingStrategy(s as RoutingStrategy);
    for (const ok of [{ kind: 'union' }, { kind: 'intersection' }, { kind: 'only', source: 'step' }, { kind: 'priority', order: ['personal', 'matrix', 'step'] }]) assert.deepEqual(check(ok), []);
    for (const s of [...GARBAGE, { kind: 'bogus' }, { kind: 'priority' }, { kind: 'priority', order: 'matrix' }]) assert.deepEqual(check(s), ['routing.unknown_strategy']);
    assert.deepEqual(check({ kind: 'only', source: 'bogus' }), ['routing.unknown_source']);
    assert.deepEqual(check({ kind: 'priority', order: ['matrix', 'toString'] }), ['routing.unknown_source']);
    assert.deepEqual(check({ kind: 'priority', order: [] }), ['routing.empty_order']);
    assert.deepEqual(check({ kind: 'priority', order: ['matrix', 'matrix'] }), ['routing.duplicate_source']);
  });
  it('refs that cannot be read are reported, the rest is routed', () => {
    for (const r of [...GARBAGE, { type: 'sms' }, { type: 'push', channelId: 5 }, { type: 'push', channelId: null }]) {
      const got = run({ matrix: [r, ...m] as ChannelRef[] }, { kind: 'union' });
      assert.deepEqual(got, { status: 'ok', channels: m, rejected: [], problems: [{ code: 'route.malformed' }] }, JSON.stringify(r));
    }
    for (const v of [7, 'x', {}, true]) {
      const got = run({ matrix: v as unknown as ChannelRef[], personal }, { kind: 'union' });
      assert.deepEqual(got, { status: 'ok', channels: personal, rejected: [], problems: [{ code: 'route.malformed' }] });
    }
    // null is a source that does not apply
    assert.deepEqual(run({ matrix: null as unknown as ChannelRef[], personal }, { kind: 'intersection' }).problems, []);
    assert.equal(run({ matrix: null as unknown as ChannelRef[], personal }, { kind: 'intersection' }).status, 'ok');
  });
});

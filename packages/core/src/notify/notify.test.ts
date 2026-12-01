import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import {
  routeByMatrix, routeByPolicyStep, combineRouting, hasNoEnabledChannel,
  isQuiet, quietHoursEnd, planPersonalDelivery, validateUserRule, personalChannelRefs,
  renderTemplate, validateTemplate, truncateRenderedHtml, N5_VARIABLES, escapeHtml,
  webhookCanonicalString, checkReplayWindow, notificationDedupKey,
  nextDigestAt, digestDue, normalizeDigestSections, digestWindow, validateDigestSettings, latestDigestAtOrBefore,
  safeSubject, checkEmailAddress, zonedToUtc, parseTimeOfDay, isValidTimeZone, localParts,
} from './index.ts';
import type {
  Channel, UserRule, UserContact, RoutingStrategy, PersonalInput, ShiftAndQuietPolicy, RenderOptions,
} from './index.ts';

const iso = (s: string): number => Date.parse(s);
const chars = (...cps: number[]): string => String.fromCharCode(...cps);

describe('routing', () => {
  const channels: Channel[] = [
    { id: 'c1', type: 'telegram', enabled: true },
    { id: 'c2', type: 'email', enabled: false },
    { id: 'c3', type: 'push', enabled: true },
  ];
  const routes = [
    { event: 'critical', channelId: 'c1' }, { event: 'critical', channelId: 'c2' },
    { event: 'critical', channelId: 'zz' }, { event: 'critical', channelId: 'c1' },
    { event: 'recovery', channelId: 'c3' },
  ] as const;
  it('matrix: per event, disabled and unknown reported, duplicates dropped', () => {
    const r = routeByMatrix('critical', routes, channels);
    assert.deepEqual(r.channels, [{ type: 'telegram', channelId: 'c1' }]);
    assert.deepEqual(r.disabledChannelIds, ['c2']);
    assert.deepEqual(r.unknownChannelIds, ['zz']);
    assert.deepEqual(routeByMatrix('digest', routes, channels).channels, []);
  });
  it('policy step channel targets', () => {
    const r = routeByPolicyStep([{ type: 'user', id: 'u' }, { type: 'channel', id: 'c3' }, { type: 'channel', id: 'c2' }], channels);
    assert.deepEqual(r.channels, [{ type: 'push', channelId: 'c3' }]);
    assert.deepEqual(r.disabledChannelIds, ['c2']);
  });
  const m = [{ type: 'telegram', channelId: 'c1' }, { type: 'push', channelId: 'c3' }] as const;
  const personal = [{ type: 'push' }, { type: 'email' }] as const;
  it('strategies', () => {
    const run = (s: RoutingStrategy) => combineRouting({ matrix: m, personal }, s, channels);
    assert.deepEqual(run({ kind: 'union' }), { status: 'ok', channels: [m[0], m[1], personal[0], personal[1]], rejected: [], problems: [] });
    assert.deepEqual(run({ kind: 'intersection' }), { status: 'ok', channels: [m[1]], rejected: [], problems: [] });
    assert.deepEqual(run({ kind: 'only', source: 'personal' }), { status: 'ok', channels: [...personal], rejected: [], problems: [] });
    assert.deepEqual(run({ kind: 'priority', order: ['step', 'personal', 'matrix'] }), { status: 'ok', channels: [...personal], rejected: [], problems: [] });
    assert.deepEqual(run({ kind: 'priority', order: ['matrix', 'personal'] }), { status: 'ok', channels: [...m], rejected: [], problems: [] });
  });
  it('intersection keeps only refs every source allows', () => {
    const both = combineRouting(
      { matrix: [{ type: 'push', channelId: 'c3' }], step: [{ type: 'push', channelId: 'c9' }] }, { kind: 'intersection' }, channels);
    assert.equal(both.status, 'no_channel'); // two different concrete push channels do not agree
    const mixed = combineRouting({ matrix: [{ type: 'push', channelId: 'c3' }], personal: [{ type: 'push' }] }, { kind: 'intersection' }, channels);
    assert.deepEqual(mixed, { status: 'ok', channels: [{ type: 'push', channelId: 'c3' }], rejected: [], problems: [] });
    // a source listed first with a type-only ref must not smuggle in channels the other source does not allow
    const reversed = combineRouting({ matrix: [{ type: 'telegram', channelId: 'c1' }, { type: 'push', channelId: 'c3' }], personal: [{ type: 'telegram' }] }, { kind: 'intersection' }, channels);
    assert.deepEqual(reversed, { status: 'ok', channels: [{ type: 'telegram', channelId: 'c1' }], rejected: [], problems: [] });
  });
  it('refs are rechecked against the organisation', () => {
    const r = combineRouting(
      { matrix: [{ type: 'telegram', channelId: 'c1' }, { type: 'email', channelId: 'c2' }, { type: 'push', channelId: 'gone' }, { type: 'email', channelId: 'c1' }] },
      { kind: 'union' }, channels);
    assert.deepEqual(r, {
      status: 'ok',
      channels: [{ type: 'telegram', channelId: 'c1' }],
      rejected: [{ type: 'email', channelId: 'c2' }, { type: 'push', channelId: 'gone' }, { type: 'email', channelId: 'c1' }],
      problems: [],
    });
    const none = combineRouting({ matrix: [{ type: 'email', channelId: 'c2' }] }, { kind: 'union' }, channels);
    assert.deepEqual(none, { status: 'no_channel', reason: 'nothing_selected', rejected: [{ type: 'email', channelId: 'c2' }], problems: [] });
  });
  it('priority skips present but empty sources', () => {
    const r = combineRouting({ matrix: [], personal }, { kind: 'priority', order: ['matrix', 'personal'] }, channels);
    assert.deepEqual(r, { status: 'ok', channels: [...personal], rejected: [], problems: [] });
  });
  it('no channel is explicit', () => {
    assert.deepEqual(combineRouting({ matrix: [] }, { kind: 'union' }, channels), { status: 'no_channel', reason: 'nothing_selected', rejected: [], problems: [] });
    const off = channels.map((c) => ({ ...c, enabled: false }));
    assert.deepEqual(combineRouting({}, { kind: 'union' }, off), { status: 'no_channel', reason: 'no_enabled_channel', rejected: [], problems: [] });
    assert.deepEqual(combineRouting({ matrix: [{ type: 'telegram' }] }, { kind: 'only', source: 'step' }, channels), { status: 'no_channel', reason: 'nothing_selected', rejected: [], problems: [] });
    assert.equal(hasNoEnabledChannel(off), true);
    assert.equal(hasNoEnabledChannel([]), true);
    assert.equal(hasNoEnabledChannel(channels), false);
  });
});

describe('time zones', () => {
  it('rejects undefined and empty zones instead of using the host zone', () => {
    assert.equal(isValidTimeZone(undefined), false);
    assert.equal(isValidTimeZone(''), false);
    assert.equal(isValidTimeZone('Nope/Zone'), false);
    assert.equal(isValidTimeZone('Europe/Berlin'), true);
    assert.throws(() => localParts(0, undefined as unknown as string), RangeError);
  });
  it('instants above 8.64e15 are rejected', () => {
    assert.throws(() => localParts(8.64e15 + 1, 'UTC'), RangeError);
    assert.throws(() => localParts(Number.NaN, 'UTC'), RangeError);
  });
  it('the formatter cache is bounded and stays correct', () => {
    const zones = Intl.supportedValuesOf('timeZone');
    assert.ok(zones.length > 100);
    for (const z of zones.slice(0, 150)) localParts(0, z);
    assert.equal(localParts(0, 'Europe/Moscow').hour, 3);
  });
  it('time of day: HH:MM and the Postgres HH:MM:00 only', () => {
    assert.deepEqual(parseTimeOfDay('09:05'), { hour: 9, minute: 5 });
    assert.deepEqual(parseTimeOfDay('09:00:00'), { hour: 9, minute: 0 });
    assert.equal(parseTimeOfDay('09:00:30'), null);
    assert.equal(parseTimeOfDay('24:00'), null);
    assert.equal(parseTimeOfDay('9:00'), null);
    assert.equal(parseTimeOfDay(900), null);
  });
  it('zonedToUtc: a missing time becomes the end of the gap, an ambiguous one the first occurrence (Berlin 2026)', () => {
    const d = (day: number, month: number) => ({ year: 2026, month, day });
    assert.equal(zonedToUtc(d(29, 3), 2, 30, 'Europe/Berlin'), iso('2026-03-29T01:00:00Z')); // 03:00 CEST
    assert.equal(zonedToUtc(d(29, 3), 2, 0, 'Europe/Berlin'), iso('2026-03-29T01:00:00Z'));
    assert.equal(zonedToUtc(d(25, 10), 2, 30, 'Europe/Berlin'), iso('2026-10-25T00:30:00Z'));
    assert.equal(zonedToUtc(d(1, 6), 9, 0, 'Europe/Moscow'), iso('2026-06-01T06:00:00Z'));
    // a zone with a 30 minute shift (Lord Howe, 2026-10-04 02:00 -> 02:30)
    assert.equal(zonedToUtc({ year: 2026, month: 10, day: 4 }, 2, 15, 'Australia/Lord_Howe'), iso('2026-10-03T15:30:00Z'));
  });
});

describe('quiet hours and personal rules', () => {
  const Q = { from: '22:00', to: '08:00' };
  it('over midnight in the user zone', () => {
    assert.equal(isQuiet(iso('2026-06-01T20:00:00Z'), Q, 'Europe/Moscow'), true); // 23:00
    assert.equal(isQuiet(iso('2026-06-01T02:00:00Z'), Q, 'Europe/Moscow'), true); // 05:00
    assert.equal(isQuiet(iso('2026-06-01T05:00:00Z'), Q, 'Europe/Moscow'), false); // 08:00 end is exclusive
    assert.equal(isQuiet(iso('2026-06-01T12:00:00Z'), Q, 'Europe/Moscow'), false);
    assert.equal(isQuiet(iso('2026-06-01T12:00:00Z'), Q, 'UTC'), false);
    assert.equal(isQuiet(iso('2026-06-01T23:00:00Z'), Q, 'UTC'), true);
  });
  it('same-day window, invalid windows, Postgres time', () => {
    assert.equal(isQuiet(iso('2026-06-01T13:30:00Z'), { from: '13:00', to: '14:00' }, 'UTC'), true);
    assert.equal(isQuiet(iso('2026-06-01T14:00:00Z'), { from: '13:00', to: '14:00' }, 'UTC'), false);
    assert.equal(isQuiet(iso('2026-06-01T13:30:00Z'), { from: '13:00', to: '13:00' }, 'UTC'), false);
    assert.equal(isQuiet(iso('2026-06-01T13:30:00Z'), { from: 'x', to: '13:00' }, 'UTC'), false);
    assert.equal(isQuiet(iso('2026-06-01T13:30:00Z'), { from: '13:00:00', to: '14:00:00' }, 'UTC'), true);
    assert.throws(() => isQuiet(0, Q, 'Nope/Zone'), RangeError);
  });
  it('DST: the window follows the wall clock', () => {
    assert.equal(isQuiet(iso('2026-03-29T00:30:00Z'), Q, 'Europe/Berlin'), true);
    assert.equal(isQuiet(iso('2026-03-29T05:59:00Z'), Q, 'Europe/Berlin'), true);
    assert.equal(isQuiet(iso('2026-03-29T06:00:00Z'), Q, 'Europe/Berlin'), false);
    assert.equal(isQuiet(iso('2026-03-28T06:59:00Z'), Q, 'Europe/Berlin'), true);
    assert.equal(isQuiet(iso('2026-03-28T07:00:00Z'), Q, 'Europe/Berlin'), false);
  });
  it('quiet hours end, also on both passes of the repeated hour and for from == to', () => {
    assert.equal(quietHoursEnd(iso('2026-06-01T20:00:00Z'), Q, 'Europe/Moscow'), iso('2026-06-02T05:00:00Z'));
    assert.equal(quietHoursEnd(iso('2026-06-01T02:00:00Z'), Q, 'Europe/Moscow'), iso('2026-06-01T05:00:00Z'));
    assert.equal(quietHoursEnd(0, { from: 'bad', to: 'bad' }, 'UTC'), null);
    assert.equal(quietHoursEnd(iso('2026-03-28T22:00:00Z'), Q, 'Europe/Berlin'), iso('2026-03-29T06:00:00Z'));
    // window 22:00-02:30 on the fall-back night (02:00-03:00 is repeated)
    const fb = { from: '22:00', to: '02:30' };
    assert.equal(quietHoursEnd(iso('2026-10-25T00:10:00Z'), fb, 'Europe/Berlin'), iso('2026-10-25T00:30:00Z')); // 02:10 CEST
    assert.equal(quietHoursEnd(iso('2026-10-25T01:10:00Z'), fb, 'Europe/Berlin'), iso('2026-10-25T01:30:00Z')); // 02:10 CET
    assert.equal(quietHoursEnd(0, { from: '10:00', to: '10:00' }, 'UTC'), null);
    assert.equal(quietHoursEnd(0, { from: '10:00:30', to: '11:00' }, 'UTC'), null);
  });

  const contacts: UserContact[] = [
    { type: 'push', value: 'tok', verifiedAtMs: 1 },
    { type: 'telegram', value: '@a', verifiedAtMs: null },
    { type: 'email', value: 'a@b.io', verifiedAtMs: 1 },
  ];
  const steps = [{ channel: 'push', delayS: 0 }, { channel: 'telegram', delayS: 60 }, { channel: 'email', delayS: 300 }] as const;
  const rule = (o: Partial<UserRule> = {}): UserRule => ({ severity: 'warning', steps, quietHours: null, onlyOnShift: false, ...o });
  const policy = (o: Partial<ShiftAndQuietPolicy> = {}): ShiftAndQuietPolicy => ({
    onlyOnShiftMutesCritical: true, onlyOnShiftMutesDirectlyNamed: true, quietHoursAction: 'drop', postponedSteps: 'spread', ...o,
  });
  const limits = { maxDelayS: 3600, maxSteps: 10 };
  const base = {
    severity: 'warning', atMs: iso('2026-06-01T12:00:00Z'), timeZone: 'UTC', onShift: true, directlyNamed: false,
    contacts, policy: policy(), limits,
  } as const;
  const plan = (o: Partial<PersonalInput> & { rules: readonly UserRule[] }) => planPersonalDelivery({ ...base, ...o });

  it('sequence with delays, unverified skipped', () => {
    const p = plan({ rules: [rule()] });
    assert.equal(p.status, 'deliver');
    assert.deepEqual(p.steps.map((s) => [s.channel, (s.sendAtMs ?? 0) - base.atMs]), [['push', 0], ['email', 300_000]]);
    assert.deepEqual(p.skipped, [{ index: 1, channel: 'telegram', reason: 'unverified' }]);
    assert.deepEqual(personalChannelRefs(p), [{ type: 'push' }, { type: 'email' }]);
  });
  it('I2: a step returns the verified contacts to send to; only a finite time is verified', () => {
    const many: UserContact[] = [
      { type: 'push', value: 'old', verifiedAtMs: null },
      { type: 'push', value: 'a', verifiedAtMs: 5 },
      { type: 'push', value: 'nan', verifiedAtMs: Number.NaN },
      { type: 'push', value: 'inf', verifiedAtMs: Number.POSITIVE_INFINITY },
      { type: 'push', value: 'b', verifiedAtMs: 0 },
      { type: 'push', value: 'u', verifiedAtMs: undefined as unknown as null },
    ];
    const p = plan({ rules: [rule({ steps: [{ channel: 'push', delayS: 0 }] })], contacts: many });
    assert.deepEqual(p.steps[0]?.contacts.map((c) => c.value), ['a', 'b']);
    const none = plan({ rules: [rule({ steps: [{ channel: 'push', delayS: 0 }] })], contacts: many.filter((c) => c.value === 'nan' || c.value === 'inf') });
    assert.deepEqual(none.skipped, [{ index: 0, channel: 'push', reason: 'unverified' }]);
  });
  it('missing contact is skipped', () => {
    const p = plan({ rules: [rule()], contacts: [] });
    assert.equal(p.status, 'nothing_to_send');
    assert.deepEqual(p.skipped.map((s) => s.reason), ['no_contact', 'no_contact', 'no_contact']);
  });
  it('no rule for the severity', () => {
    assert.equal(plan({ rules: [rule()], severity: 'critical' }).status, 'no_rule');
  });
  it('I4: a repeated channel stays in the sequence, an empty sequence is invalid', () => {
    const p = plan({ rules: [rule({ steps: [{ channel: 'push', delayS: 0 }, { channel: 'push', delayS: 120 }] })] });
    assert.deepEqual(p.steps.map((s) => [s.channel, s.delayS]), [['push', 0], ['push', 120]]);
    assert.deepEqual(personalChannelRefs(p), [{ type: 'push' }]);
    assert.deepEqual(validateUserRule(rule({ steps: [] }), limits), [{ code: 'rule.steps.empty' }]);
    const e = plan({ rules: [rule({ steps: [] })] });
    assert.equal(e.status, 'invalid_rule');
    assert.deepEqual(e.ruleErrors, [{ code: 'rule.steps.empty' }]);
  });
  it('I5: only_on_shift for critical and for directly named people is a parameter (Q-30)', () => {
    const r = [rule({ onlyOnShift: true })];
    const c = [rule({ severity: 'critical', onlyOnShift: true })];
    assert.equal(plan({ rules: r, onShift: false }).status, 'not_on_shift');
    assert.equal(plan({ rules: r }).status, 'deliver');
    assert.equal(plan({ rules: c, severity: 'critical', onShift: false, policy: policy({ onlyOnShiftMutesCritical: true }) }).status, 'not_on_shift');
    assert.equal(plan({ rules: c, severity: 'critical', onShift: false, policy: policy({ onlyOnShiftMutesCritical: false }) }).status, 'deliver');
    assert.equal(plan({ rules: r, onShift: false, directlyNamed: true, policy: policy({ onlyOnShiftMutesDirectlyNamed: true }) }).status, 'not_on_shift');
    assert.equal(plan({ rules: r, onShift: false, directlyNamed: true, policy: policy({ onlyOnShiftMutesDirectlyNamed: false }) }).status, 'deliver');
    assert.equal(plan({ rules: r, onShift: false, directlyNamed: false, policy: policy({ onlyOnShiftMutesDirectlyNamed: false }) }).status, 'not_on_shift');
  });
  const quiet = { from: '22:00', to: '08:00' };
  it('quiet hours silence warning, critical passes', () => {
    const at = iso('2026-06-01T23:30:00Z');
    const w = plan({ atMs: at, rules: [rule({ quietHours: quiet })] });
    assert.equal(w.status, 'nothing_to_send');
    assert.ok(w.skipped.some((s) => s.reason === 'quiet_hours'));
    const c = plan({ severity: 'critical', atMs: at, rules: [rule({ severity: 'critical', quietHours: quiet })] });
    assert.equal(c.status, 'deliver');
  });
  it('I6: quiet hours drop or postpone, by parameter (Q-30)', () => {
    const at = iso('2026-06-01T23:30:00Z');
    const r = [rule({ quietHours: quiet, steps: [{ channel: 'push', delayS: 0 }] })];
    const dropped = plan({ atMs: at, rules: r, policy: policy({ quietHoursAction: 'drop' }) });
    assert.deepEqual(dropped.skipped, [{ index: 0, channel: 'push', reason: 'quiet_hours' }]);
    const postponed = plan({ atMs: at, rules: r, policy: policy({ quietHoursAction: 'postpone' }) });
    assert.equal(postponed.status, 'deliver');
    assert.equal(postponed.steps[0]?.sendAtMs, iso('2026-06-02T08:00:00Z'));
    assert.equal(postponed.steps[0]?.postponed, true);
    const open = plan({ atMs: iso('2026-06-01T12:00:00Z'), rules: r, policy: policy({ quietHoursAction: 'postpone' }) });
    assert.equal(open.steps[0]?.postponed, false);
  });
  it('a step delayed into quiet hours is silenced, an earlier one is not', () => {
    const at = iso('2026-06-01T21:58:00Z');
    const p = plan({ atMs: at, rules: [rule({ quietHours: quiet })] });
    assert.deepEqual(p.steps.map((s) => s.channel), ['push']);
    assert.ok(p.skipped.some((s) => s.channel === 'email' && s.reason === 'quiet_hours'));
  });
  it('I3: a bad time zone never throws; critical is unaffected, others are "not quiet" with the problem reported', () => {
    const at = iso('2026-06-01T23:30:00Z');
    for (const tz of ['Nope/Zone', '', undefined as unknown as string]) {
      const c = plan({ severity: 'critical', timeZone: tz, atMs: at, rules: [rule({ severity: 'critical', quietHours: quiet })] });
      assert.equal(c.status, 'deliver');
      assert.deepEqual(c.problems, []);
      const w = plan({ timeZone: tz, atMs: at, rules: [rule({ quietHours: quiet })] });
      assert.equal(w.status, 'deliver');
      assert.deepEqual(w.problems, [{ code: 'plan.invalid_time_zone' }]);
    }
    const noQuiet = plan({ timeZone: 'Nope/Zone', rules: [rule()] });
    assert.deepEqual(noQuiet.problems, []);
  });
  it('a time past the last instant is reported, the step is sent at once', () => {
    const far = plan({ atMs: 8.64e15 - 1000, rules: [rule()] });
    assert.deepEqual(far.problems, [{ code: 'plan.invalid_instant' }]);
    assert.deepEqual(far.steps.map((x) => x.sendAtMs), [8.64e15 - 1000, null]);
  });
  it('validation, including the delay limit and Postgres time', () => {
    assert.deepEqual(validateUserRule(rule(), limits), []);
    const errs = validateUserRule(rule({ steps: [{ channel: 'push', delayS: -1 }], quietHours: { from: '9:00', to: '09:00' } }), limits);
    assert.deepEqual(errs.map((e) => e.code).sort(), ['rule.quiet_hours.invalid_time', 'rule.step.invalid_delay']);
    assert.equal(validateUserRule(rule({ quietHours: { from: '10:00', to: '10:00' } }), limits)[0]?.code, 'rule.quiet_hours.empty_window');
    assert.deepEqual(validateUserRule(rule({ quietHours: { from: '22:00:00', to: '08:00:00' } }), limits), []);
    assert.deepEqual(validateUserRule(rule({ steps: [{ channel: 'push', delayS: 3601 }] }), limits), [{ code: 'rule.step.delay_too_large', index: 0 }]);
    assert.deepEqual(validateUserRule(rule({ steps: [{ channel: 'push', delayS: Number.NaN }] }), limits), [{ code: 'rule.step.invalid_delay', index: 0 }]);
    assert.equal(plan({ rules: [rule({ steps: [{ channel: 'push', delayS: 9999 }] })] }).status, 'invalid_rule');
  });
});

describe('templates', () => {
  const N5 = '🔴 <b>CRITICAL</b> — {{env.name}}\n\n<b>{{service.name}}</b>: {{check.title}}\n{{#cause}}Вероятная причина: {{cause}}{{/cause}}\nС {{incident.started_at | time}} · {{incident.regions}}\n\nДежурит: {{oncall.telegram}}\n\n[Беру] [Открыть]';
  const ctx = {
    'env.name': 'production', 'service.name': 'gateway', 'check.title': '/push-api/health → 503',
    cause: 'квота FCM', 'incident.started_at': iso('2026-06-01T00:12:00Z'), 'incident.regions': '3 региона', 'oncall.telegram': '@anya_k',
  };
  const opts = (channel: RenderOptions['channel'], o: Partial<RenderOptions> = {}): RenderOptions => ({
    channel, timeZone: 'Europe/Moscow', limit: 4096, maxValueLength: 1000, ...o,
  });
  const tg = opts('telegram');
  const codes = (s: string, channel: 'telegram' | 'email' | 'push' = 'telegram') => validateTemplate(s, { channel }).map((e) => e.code);

  it('renders the N5 template', () => {
    const r = renderTemplate(N5, ctx, tg);
    assert.ok(r.ok);
    assert.ok(r.text.includes('<b>gateway</b>: /push-api/health → 503'));
    assert.ok(r.text.includes('Вероятная причина: квота FCM'));
    assert.ok(r.text.includes('С 03:12 · 3 региона'));
    assert.equal(r.truncated, false);
  });
  it('a falsy section disappears, a missing variable is empty', () => {
    const r = renderTemplate('a{{#cause}}[{{cause}}]{{/cause}}b{{deploy.version}}c', { cause: '' }, tg);
    assert.deepEqual(r, { ok: true, text: 'abc', truncated: false, problems: [] });
  });
  it('an empty result is an error', () => {
    for (const t of ['{{cause}}', '  <b>{{cause}}</b> ', '{{#cause}}x{{/cause}}']) {
      const r = renderTemplate(t, {}, tg);
      assert.ok(!r.ok && r.errors[0]?.code === 'template.render.empty', t);
    }
    assert.ok(!renderTemplate('{{cause}}', { cause: chars(0, 0x202e) }, opts('push')).ok);
  });
  it('escapes values for telegram and email, not for push', () => {
    const c = { 'check.title': '<script>&"\'' };
    assert.equal(escapeHtml('<&>"\''), '&lt;&amp;&gt;&quot;&#39;');
    const t = renderTemplate('{{check.title}}', c, tg);
    assert.ok(t.ok && t.text === '&lt;script&gt;&amp;&quot;&#39;');
    const e = renderTemplate('<p>{{check.title}}</p>', c, opts('email'));
    assert.ok(e.ok && e.text === '<p>&lt;script&gt;&amp;&quot;&#39;</p>');
    const p = renderTemplate('{{check.title}}', c, opts('push'));
    assert.ok(p.ok && p.text === '<script>&"\'');
  });
  it('a value cannot inject a tag', () => {
    const r = renderTemplate('<b>{{service.name}}</b>', { 'service.name': '</b><a href="x">' }, tg);
    assert.ok(r.ok && !r.text.includes('<a'));
  });
  it('I14: a value containing {{...}} is printed as text, not evaluated once more', () => {
    const r = renderTemplate('{{check.title}}|{{cause}}', { 'check.title': '{{cause}}{{#cause}}x{{/cause}}', cause: 'SECRET' }, tg);
    assert.ok(r.ok);
    assert.equal(r.text, '{{cause}}{{#cause}}x{{/cause}}|SECRET');
  });
  it('unknown variable, no prototype or deep access', () => {
    for (const bad of ['{{foo}}', '{{__proto__}}', '{{constructor}}', '{{env.name.length}}', '{{env}}', '{{toString}}', '{{service.name.__proto__}}']) {
      assert.ok(codes(bad, 'push').length > 0, bad);
    }
    assert.equal(codes('{{foo}}', 'push')[0], 'template.unknown_variable');
    assert.equal(codes('{{__proto__}}', 'push')[0], 'template.bad_path');
    assert.deepEqual(validateTemplate('{{foo}}', { channel: 'push', variables: ['foo'] }), []);
  });
  it('variable names: every N5 name is a valid path, odd names are rejected even if whitelisted', () => {
    assert.equal(N5_VARIABLES.length, 10);
    for (const v of N5_VARIABLES) assert.deepEqual(codes(`{{${v}}}`, 'push'), [], v);
    for (const v of ['__proto__', 'Env.Name', 'a..b', 'a.', '.a', '1a', 'a-b', 'a b']) {
      const r = validateTemplate(`{{${v}}}`, { channel: 'push', variables: [v] });
      assert.equal(r[0]?.code, 'template.bad_path', v);
    }
  });
  it('the context is only read through the whitelist and own keys', () => {
    const polluted = Object.create({ cause: 'inherited' }) as Record<string, string>;
    const r = renderTemplate('[{{cause}}]', polluted, opts('push'));
    assert.ok(r.ok && r.text === '[]');
    const extra = renderTemplate('[{{cause}}]', { cause: 'x', secret: 'S' }, opts('push'));
    assert.ok(extra.ok && extra.text === '[x]');
    const obj = renderTemplate('[{{cause}}]', { cause: { toString: () => 'EVIL' } as unknown as string }, opts('push'));
    assert.ok(obj.ok && obj.text === '[]');
  });
  it('syntax errors', () => {
    assert.deepEqual(codes('{{cause', 'push'), ['template.unclosed_tag']);
    assert.deepEqual(codes('{{ }}', 'push'), ['template.empty_tag']);
    assert.deepEqual(codes('{{#cause}}x', 'push'), ['template.unclosed_section']);
    assert.deepEqual(codes('x{{/cause}}', 'push'), ['template.unexpected_close']);
    assert.deepEqual(codes('{{#cause}}{{/env.name}}', 'push'), ['template.mismatched_close']);
    assert.deepEqual(codes('{{cause | upper}}', 'push'), ['template.unknown_filter']);
    assert.deepEqual(codes('{{#cause | time}}{{/cause}}', 'push'), ['template.section_filter']);
    assert.deepEqual(codes('{{#cause}}'.repeat(6) + '{{/cause}}'.repeat(6), 'push'), ['template.too_deep']);
    assert.deepEqual(codes('x'.repeat(10_001), 'push'), ['template.too_long']);
    assert.deepEqual(codes('{{{cause}}}', 'push'), ['template.bad_path']);
    assert.deepEqual(codes('{{incident.started_at | time | time}}', 'push'), ['template.too_many_filters']);
    assert.deepEqual(codes('{{incident.started_at | time | date}}', 'push'), ['template.too_many_filters']);
  });
  it('the time filter uses the zone', () => {
    const at = iso('2026-06-01T23:30:00Z');
    const r = (tz: string) => renderTemplate('{{incident.started_at | datetime}}', { 'incident.started_at': at }, opts('push', { timeZone: tz }));
    assert.deepEqual(r('UTC'), { ok: true, text: '2026-06-01 23:30', truncated: false, problems: [] });
    assert.deepEqual(r('Europe/Moscow'), { ok: true, text: '2026-06-02 02:30', truncated: false, problems: [] });
  });
  it('html validation of the literal part', () => {
    assert.deepEqual(codes('<b>x</b> <i>y</i> <a href="https://x.io/a?b=1&amp;c=2">l</a>'), []);
    assert.deepEqual(codes('<script>x</script>'), ['template.html.tag_not_allowed', 'template.html.tag_not_allowed']);
    assert.ok(codes('<b onclick="x">x</b>').includes('template.html.tag_not_allowed'));
    assert.deepEqual(codes('<b>x'), ['template.html.unbalanced']);
    assert.deepEqual(codes('x</b>'), ['template.html.unbalanced']);
    assert.ok(codes('<b><i>x</b></i>').length > 0);
    assert.deepEqual(codes('a < b'), ['template.html.unterminated_tag']);
    assert.deepEqual(codes('a & b'), ['template.html.bad_entity']);
    assert.deepEqual(codes('<p>x</p><br>', 'email'), []);
    assert.deepEqual(codes('<p>x</p><br />', 'email'), []);
    assert.deepEqual(codes('<p>x</p><br/>', 'email'), []);
    assert.equal(codes('<p>x</p><br>', 'telegram').length > 0, true);
    assert.deepEqual(codes('<b>x & <', 'push'), []);
  });
  it('I1: a slash closes only void tags', () => {
    assert.ok(codes('<b/>x').includes('template.html.tag_not_allowed'));
    assert.ok(codes('<i/>x</i>').includes('template.html.tag_not_allowed'));
    assert.ok(codes('<a href="https://x.io/"/>x').includes('template.html.tag_not_allowed'));
    assert.ok(codes('<p/>x', 'email').includes('template.html.tag_not_allowed'));
    // truncation also treats a self-closed non-void tag as open
    assert.deepEqual(truncateRenderedHtml('<b/>abcdef', 3), { text: '<b/>ab…</b>', truncated: true });
    assert.deepEqual(truncateRenderedHtml('a<br/>bcdef', 3), { text: 'a<br/>b…', truncated: true });
  });
  it('I14: variables only in text positions', () => {
    assert.ok(codes('<a href="{{service.name}}">x</a>').includes('template.html.unterminated_tag'));
    assert.ok(codes('<{{service.name}}>x</{{service.name}}>').includes('template.html.unterminated_tag'));
    assert.ok(codes('<b {{service.name}}>x</b>').includes('template.html.unterminated_tag'));
    assert.ok(codes('<b title="{{cause}}">x</b>').includes('template.html.unterminated_tag'));
    assert.ok(codes('<a href="https://x.io/{{cause}}">x</a>').includes('template.html.unterminated_tag'));
    assert.ok(codes('&{{cause}};').includes('template.html.bad_entity'));
    assert.ok(codes('&am{{cause}}p;').includes('template.html.bad_entity'));
    assert.ok(codes('&#{{cause}};').includes('template.html.bad_entity'));
    assert.ok(codes('<{{cause}}b>x').includes('template.html.unterminated_tag'));
    assert.ok(codes('<a href="https://x.io/" {{cause}}>x</a>').includes('template.html.unterminated_tag'));
    assert.deepEqual(codes('<b>{{cause}}</b>'), []);
  });
  it('I14: obfuscated and unsafe link addresses are rejected', () => {
    const bad = [
      'javascript:alert(1)', '&#106;avascript:alert(1)', 'JAVASCRIPT:alert(1)', 'java\tscript:alert(1)', ' https://x.io',
      'data:text/html,x', '//evil.io', 'HTTPS://x.io', 'http://', 'https://', 'https:///path', 'https://user@evil.io/',
      'https://good.io@evil.io/', 'https://user:pw@evil.io/', 'https://x.io/a&b', 'https://x.io/a&#99999999;',
      'https://x.io/a&#xD800;', 'https://x.io/' + chars(0x202e) + 'gpj', 'https://x.io/a b', 'ftp://x.io/', 'tg://', '/relative',
      'https://&#101;vil.io/',
    ];
    for (const href of bad) assert.ok(codes(`<a href="${href}">x</a>`).length > 0, href);
    assert.ok(codes('<a href=\'https://x.io/\'>x</a>').length > 0); // single quotes
    assert.ok(codes('<a href=https://x.io/>x</a>').length > 0); // no quotes
    assert.ok(codes('<a href="https://x.io/" target="_blank">x</a>').length > 0); // extra attribute
    for (const href of ['https://x.io', 'http://x.io/a?b=1&amp;c=2#f', 'tg://resolve?domain=bot', 'https://x.io/a&#38;b']) {
      assert.deepEqual(codes(`<a href="${href}">x</a>`), [], href);
    }
  });
  it('I14: nested links are rejected, also through a section', () => {
    assert.ok(codes('<a href="https://x.io/">a<a href="https://y.io/">b</a></a>').includes('template.html.nested_link'));
    assert.ok(codes('<a href="https://x.io/">{{#cause}}<a href="https://y.io/">b</a>{{/cause}}</a>').includes('template.html.nested_link'));
    assert.deepEqual(codes('<a href="https://x.io/">a</a><a href="https://y.io/">b</a>'), []);
  });
  it('numeric entities must name a real character', () => {
    for (const e of ['&#0;', '&#99999999;', '&#1114112;', '&#xD800;', '&#x110000;', '&#128;', '&#8;']) assert.ok(codes(`x${e}`).length > 0, e);
    for (const e of ['&#169;', '&#x1F600;', '&#10;', '&amp;', '&lt;']) assert.deepEqual(codes(`x${e}`), [], e);
  });
  it('tags must balance inside a section', () => {
    assert.ok(codes('{{#cause}}<b>{{/cause}}x</b>').length > 0);
    assert.deepEqual(codes('{{#cause}}<b>{{cause}}</b>{{/cause}}'), []);
  });
  it('telegram limit truncates without cutting tag or entity', () => {
    const r = renderTemplate('<b>{{check.error}}</b>', { 'check.error': '&'.repeat(5000) }, opts('telegram', { maxValueLength: 10_000 }));
    assert.ok(r.ok && r.truncated);
    assert.ok(r.text.startsWith('<b>') && r.text.endsWith('…</b>'));
    const visible = r.text.replace(/<[^>]+>/g, '').replace(/&amp;/g, '&');
    assert.equal(visible.length, 4096);
    assert.ok(!/&(?!amp;)/.test(r.text));
  });
  it('truncateRenderedHtml closes open tags and keeps surrogate pairs whole', () => {
    assert.deepEqual(truncateRenderedHtml('<b><i>abcdef</i></b>', 4), { text: '<b><i>abc…</i></b>', truncated: true });
    assert.deepEqual(truncateRenderedHtml('ab😀cd', 4), { text: 'ab…', truncated: true });
    assert.deepEqual(truncateRenderedHtml('a&amp;b&lt;c', 3), { text: 'a&amp;…', truncated: true });
    assert.deepEqual(truncateRenderedHtml('<b>abc</b>', 3), { text: '<b>abc</b>', truncated: false });
    assert.deepEqual(truncateRenderedHtml('a<br>bcdef', 3), { text: 'a<br>b…', truncated: true });
    // a ">" inside an attribute-like text is not a tag boundary
    assert.deepEqual(truncateRenderedHtml('<a title=">">abcdef', 4), { text: '<a title=">">a…</a>', truncated: true });
  });
  it('I12: limits are required and positive integers', () => {
    for (const limit of [0, -1, Number.NaN, 1.5, Number.POSITIVE_INFINITY, undefined as unknown as number]) {
      const r = renderTemplate('x{{cause}}', { cause: 'y' }, opts('telegram', { limit }));
      assert.ok(!r.ok && r.errors.some((e) => e.code === 'template.render.bad_limit'), String(limit));
    }
    const v = renderTemplate('x{{cause}}', { cause: 'y' }, opts('telegram', { maxValueLength: 0 }));
    assert.ok(!v.ok && v.errors[0]?.code === 'template.render.bad_limit');
  });
  it('I12: push limit is in bytes of the JSON-escaped payload', () => {
    const jsonBytes = (s: string): number => Buffer.byteLength(JSON.stringify(s)) - 2;
    for (const [value, limit] of [['"'.repeat(600), 1000], ['😀'.repeat(600), 1000], ['я'.repeat(600), 1000], ['a\n'.repeat(500), 1000], ['a'.repeat(600), 100]] as const) {
      const r = renderTemplate('{{cause}}', { cause: value }, opts('push', { limit, maxValueLength: 5000 }));
      assert.ok(r.ok && r.truncated, value.slice(0, 2));
      assert.ok(jsonBytes(r.text) <= limit, `${jsonBytes(r.text)} > ${limit}`);
      assert.ok(jsonBytes(r.text) > limit - 8, 'cut no earlier than needed');
      assert.ok(r.text.endsWith('…'));
    }
    const fits = renderTemplate('{{cause}}', { cause: '"'.repeat(10) }, opts('push', { limit: 20 }));
    assert.deepEqual(fits, { ok: true, text: '"'.repeat(10), truncated: false, problems: [] });
    const over = renderTemplate('{{cause}}', { cause: '"'.repeat(10) }, opts('push', { limit: 19 }));
    assert.ok(over.ok && over.truncated);
  });
  it('I13: dangerous characters are removed from values', () => {
    const dirty = `a${chars(0)}b${chars(0x85)}c${chars(13)}d${chars(0xd800)}e${chars(0xdc00)}f${chars(0x202e)}g${chars(0x2066)}h\ti\nj${chars(0x1b)}k😀`;
    for (const channel of ['telegram', 'email', 'push'] as const) {
      const r = renderTemplate('{{cause}}', { cause: dirty }, opts(channel));
      assert.ok(r.ok, channel);
      assert.equal(r.text, 'abcdefgh\ti\njk😀', channel);
    }
  });
  it('values are capped before rendering', () => {
    const r = renderTemplate('{{cause}}', { cause: 'x'.repeat(100_000) }, opts('push', { maxValueLength: 50, limit: 5000 }));
    assert.ok(r.ok);
    assert.equal(Array.from(r.text).length, 50);
    assert.ok(r.text.endsWith('…'));
    const emoji = renderTemplate('{{cause}}', { cause: '😀'.repeat(100) }, opts('push', { maxValueLength: 10, limit: 5000 }));
    assert.ok(emoji.ok && emoji.text === '😀'.repeat(9) + '…');
  });
});

describe('webhook, dedup, email, digest', () => {
  it('canonical string', () => {
    assert.deepEqual(webhookCanonicalString({ timestampSec: 1700000000, deliveryId: 'out_42', body: '{"a":1}\nx' }), {
      ok: true, canonical: 'dozor-webhook-v1\n1700000000\nout_42\n{"a":1}\nx',
    });
    assert.deepEqual(webhookCanonicalString({ timestampSec: 1.5, deliveryId: 'a', body: '' }), { ok: false, reason: 'bad_timestamp' });
    assert.deepEqual(webhookCanonicalString({ timestampSec: 1, deliveryId: 'a\nb', body: '' }), { ok: false, reason: 'bad_delivery_id' });
    assert.deepEqual(webhookCanonicalString({ timestampSec: 1, deliveryId: '', body: '' }), { ok: false, reason: 'bad_delivery_id' });
  });
  it('replay window', () => {
    assert.deepEqual(checkReplayWindow(1000, 1300, 300), { ok: true });
    assert.deepEqual(checkReplayWindow(1000, 1301, 300), { ok: false, reason: 'too_old' });
    assert.deepEqual(checkReplayWindow(1300, 1000, 300), { ok: true });
    assert.deepEqual(checkReplayWindow(1301, 1000, 300), { ok: false, reason: 'too_far_in_future' });
    assert.deepEqual(checkReplayWindow(-1, 1000, 300), { ok: false, reason: 'malformed' });
    assert.deepEqual(checkReplayWindow(Number.NaN, 1000, 300), { ok: false, reason: 'malformed' });
  });
  it('I10: all three numbers must be finite and the tolerance positive', () => {
    const bad = { ok: false, reason: 'malformed' } as const;
    assert.deepEqual(checkReplayWindow(1000, Number.NaN, 300), bad);
    assert.deepEqual(checkReplayWindow(1000, Number.POSITIVE_INFINITY, 300), bad);
    assert.deepEqual(checkReplayWindow(1000, 1000, Number.NaN), bad);
    assert.deepEqual(checkReplayWindow(1000, 1000, Number.POSITIVE_INFINITY), { ok: false, reason: 'malformed' });
    assert.deepEqual(checkReplayWindow(1000, 1000, 0), bad);
    assert.deepEqual(checkReplayWindow(1000, 1000, -5), bad);
    assert.deepEqual(checkReplayWindow(1000, undefined as unknown as number, 300), bad);
    assert.deepEqual(checkReplayWindow(1000, 1000, undefined as unknown as number), bad);
    assert.deepEqual(checkReplayWindow(Number.POSITIVE_INFINITY, 1000, 300), bad);
  });
  const dedup = { orgId: 'o', subjectId: 'i1', event: 'critical', recipient: 'c1', deviceId: null, step: 0, ruleStep: 0, repeat: 0 } as const;
  it('dedup key is stable and collision-free', () => {
    const a = dedup;
    assert.equal(notificationDedupKey(a), notificationDedupKey({ ...a }));
    assert.notEqual(notificationDedupKey(a), notificationDedupKey({ ...a, repeat: 1 }));
    assert.notEqual(notificationDedupKey(a), notificationDedupKey({ ...a, step: 1 }));
    assert.notEqual(notificationDedupKey(a), notificationDedupKey({ ...a, event: 'warning' }));
    assert.notEqual(notificationDedupKey({ ...a, orgId: 'o|1', subjectId: 'x' }), notificationDedupKey({ ...a, orgId: 'o', subjectId: '1|x' }));
    assert.throws(() => notificationDedupKey({ ...a, step: -1 }), RangeError);
    assert.throws(() => notificationDedupKey({ ...a, ruleStep: 1.5 }), RangeError);
  });
  it('dedup key tells personal steps and devices apart', () => {
    const a = dedup;
    assert.notEqual(notificationDedupKey(a), notificationDedupKey({ ...a, ruleStep: 1 }));
    assert.notEqual(notificationDedupKey(a), notificationDedupKey({ ...a, deviceId: 'd1' }));
    assert.notEqual(notificationDedupKey({ ...a, deviceId: 'd1' }), notificationDedupKey({ ...a, deviceId: 'd2' }));
    assert.notEqual(notificationDedupKey({ ...a, deviceId: '' }), notificationDedupKey({ ...a, deviceId: null }));
  });
  it('email header safety', () => {
    assert.equal(safeSubject('CRITICAL\r\nBcc: evil@x.io'), 'CRITICAL Bcc: evil@x.io');
    assert.ok(!/[\r\n]/.test(safeSubject('a' + chars(0x2028) + 'b\nc' + chars(0) + 'd')));
    assert.equal(Array.from(safeSubject('x'.repeat(300))).length, 200);
    assert.equal(checkEmailAddress('a.b+c@example.com').ok, true);
    for (const bad of ['a@b.io\r\nBcc: x@y.io', 'a@b.io,c@d.io', 'Name <a@b.io>', 'a b@c.io', 'a@b', '', '@b.io']) {
      assert.equal(checkEmailAddress(bad).ok, false, JSON.stringify(bad));
    }
    assert.deepEqual(checkEmailAddress('a@b.io\n'), { ok: false, reason: 'control_char' });
  });
  it('I13: the subject loses NUL, C1, lone surrogates and bidi controls', () => {
    const dirty = `a${chars(0)}b${chars(0x85)}c${chars(0xd800)}d${chars(0x202e)}e${chars(0x2067)}f${chars(0x2029)}g`;
    assert.equal(safeSubject(dirty), 'a b cdef g');
    assert.equal(safeSubject('😀'.repeat(300)).length, 200 * 2 - 2 + 1);
  });
  it('I11: a punycode TLD is a valid address; local part rules', () => {
    for (const ok of ['user@example.xn--p1ai', 'user@xn--e1afmkfd.xn--p1ai', 'a-b@x.io', "o'neil@x.io", 'a.b@x.io']) {
      assert.equal(checkEmailAddress(ok).ok, true, ok);
    }
    for (const bad of ['.a@x.io', 'a.@x.io', 'a..b@x.io', '-a@x.io', '-oProxyCommand@x.io', 'a@x.123', 'a@x.c', 'a@-x.io', 'a@x_y.io', 'a@x.xn--', 'a@@x.io', 'a@x.io@y.io', 'a'.repeat(65) + '@x.io']) {
      assert.equal(checkEmailAddress(bad).ok, false, bad);
    }
  });
  it('digest slot: daily at local time', () => {
    assert.equal(nextDigestAt(iso('2026-06-01T05:00:00Z'), '09:00', 'Europe/Moscow'), iso('2026-06-01T06:00:00Z'));
    assert.equal(nextDigestAt(iso('2026-06-01T06:00:00Z'), '09:00', 'Europe/Moscow'), iso('2026-06-02T06:00:00Z'));
    assert.equal(nextDigestAt(iso('2026-06-01T05:00:00Z'), '09:00:00', 'Europe/Moscow'), iso('2026-06-01T06:00:00Z'));
    assert.equal(nextDigestAt(0, '9am', 'UTC'), null);
    assert.equal(nextDigestAt(0, '09:00', 'Nope/Zone'), null);
    assert.equal(nextDigestAt(0, '09:00', undefined as unknown as string), null);
    assert.equal(nextDigestAt(8.64e15, '09:00', 'UTC'), null);
    assert.equal(nextDigestAt(Number.NaN, '09:00', 'UTC'), null);
  });
  it('digest slot over DST keeps the wall time; a missing time moves to the end of the gap', () => {
    assert.equal(nextDigestAt(iso('2026-03-28T08:00:00Z'), '09:00', 'Europe/Berlin'), iso('2026-03-29T07:00:00Z'));
    assert.equal(nextDigestAt(iso('2026-03-28T12:00:00Z'), '02:30', 'Europe/Berlin'), iso('2026-03-29T01:00:00Z')); // 03:00 CEST
    assert.equal(nextDigestAt(iso('2026-10-24T12:00:00Z'), '02:30', 'Europe/Berlin'), iso('2026-10-25T00:30:00Z'));
    assert.equal(nextDigestAt(iso('2026-10-25T00:30:00Z'), '02:30', 'Europe/Berlin'), iso('2026-10-26T01:30:00Z'));
  });
  it('digestDue: only slots after `since`, one digest after any downtime', () => {
    const t = '09:00';
    const z = 'Europe/Moscow';
    assert.deepEqual(digestDue(iso('2026-06-01T05:59:00Z'), iso('2026-05-31T06:00:00Z'), t, z), { due: false });
    assert.deepEqual(digestDue(iso('2026-06-01T06:00:00Z'), iso('2026-05-31T06:00:00Z'), t, z), { due: true, slotAtMs: iso('2026-06-01T06:00:00Z') });
    assert.deepEqual(digestDue(iso('2026-06-01T08:00:00Z'), iso('2026-06-01T07:00:00Z'), t, z), { due: false });
    assert.deepEqual(digestDue(iso('2026-06-04T10:00:00Z'), iso('2026-06-01T06:00:00Z'), t, z), { due: true, slotAtMs: iso('2026-06-04T06:00:00Z') });
    // five years of downtime: the slot is computed backwards from now, there is no walk
    assert.deepEqual(digestDue(iso('2026-06-04T10:00:00Z'), iso('2021-06-01T06:00:00Z'), t, z), { due: true, slotAtMs: iso('2026-06-04T06:00:00Z') });
    assert.deepEqual(digestDue(iso('2026-06-04T10:00:00Z'), 0, 'bad', z), { due: false, problem: 'invalid_settings' });
    assert.deepEqual(digestDue(iso('2026-06-04T10:00:00Z'), Number.NaN, t, z), { due: false, problem: 'invalid_settings' });
    assert.deepEqual(digestDue(iso('2026-06-04T10:00:00Z'), 0, '09:00:00', z), { due: true, slotAtMs: iso('2026-06-04T06:00:00Z') });
  });
  it('latest slot at or before now', () => {
    assert.equal(latestDigestAtOrBefore(iso('2026-06-04T05:00:00Z'), '09:00', 'Europe/Moscow'), iso('2026-06-03T06:00:00Z'));
    assert.equal(latestDigestAtOrBefore(iso('2026-06-04T06:00:00Z'), '09:00', 'Europe/Moscow'), iso('2026-06-04T06:00:00Z'));
  });
  it('digest settings are validated, a bad time is reported', () => {
    assert.deepEqual(validateDigestSettings('09:00', 'Europe/Moscow'), []);
    assert.deepEqual(validateDigestSettings('09:00:00', 'Europe/Moscow'), []);
    assert.deepEqual(validateDigestSettings('9:00', 'Europe/Moscow'), ['digest.invalid_time']);
    assert.deepEqual(validateDigestSettings('09:00:30', undefined), ['digest.invalid_time', 'digest.invalid_time_zone']);
    assert.deepEqual(validateDigestSettings(null, 'Mars/Base'), ['digest.invalid_time', 'digest.invalid_time_zone']);
  });
  it('digest sections and window', () => {
    assert.deepEqual(normalizeDigestSections(['ssl', 'services', 'ssl', 'foo']), { sections: ['services', 'ssl'], unknown: ['foo'] });
    assert.deepEqual(normalizeDigestSections([]), { sections: [], unknown: [] });
    assert.deepEqual(digestWindow(86_400_000 * 3), { fromMs: 86_400_000 * 2, toMs: 86_400_000 * 3 });
  });
});

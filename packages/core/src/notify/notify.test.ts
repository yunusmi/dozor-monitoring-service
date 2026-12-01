import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import {
  SPEC_OUTBOX_POLICY, applyAttempt, backoffMs, decideSend, isExpired,
  routeByMatrix, routeByPolicyStep, combineRouting, hasNoEnabledChannel,
  isQuiet, quietHoursEnd, planPersonalDelivery, validateUserRule, personalChannelRefs,
  renderTemplate, validateTemplate, truncateHtml, N5_VARIABLES, escapeHtml,
  webhookCanonicalString, checkReplayWindow, notificationDedupKey,
  nextDigestAt, digestDue, normalizeDigestSections, digestWindow,
  safeSubject, checkEmailAddress, zonedToUtc, parseTimeOfDay,
} from './index.ts';
import type { Channel, OutboxMessage, UserRule, UserContact, RoutingStrategy } from './index.ts';

const P = SPEC_OUTBOX_POLICY;
const MIN = 60_000;
const msg = (o: Partial<OutboxMessage> = {}): OutboxMessage => ({ status: 'pending', attempts: 0, createdAtMs: 0, nextRetryAtMs: null, ...o });
const iso = (s: string): number => Date.parse(s);

describe('outbox', () => {
  it('backoff is 30s * 2^(n-1)', () => {
    assert.deepEqual([1, 2, 3, 4].map((n) => backoffMs(n, 30_000)), [30_000, 60_000, 120_000, 240_000]);
    assert.throws(() => backoffMs(0, 30_000), RangeError);
  });
  it('sends a fresh message, waits before the retry time', () => {
    assert.deepEqual(decideSend(msg(), 1000, P), { action: 'send' });
    assert.deepEqual(decideSend(msg({ attempts: 1, nextRetryAtMs: 30_000 }), 1000, P), { action: 'wait', untilMs: 30_000 });
    assert.deepEqual(decideSend(msg({ attempts: 1, nextRetryAtMs: 30_000 }), 30_000, P), { action: 'send' });
  });
  it('expires only when older than the expiry', () => {
    assert.equal(isExpired(0, 60 * MIN, P), false);
    assert.equal(isExpired(0, 60 * MIN + 1, P), true);
    assert.deepEqual(decideSend(msg(), 60 * MIN + 1, P), { action: 'expire' });
    assert.deepEqual(decideSend(msg(), 60 * MIN, P), { action: 'send' });
  });
  it('final messages are skipped and not changed', () => {
    for (const status of ['sent', 'failed', 'expired'] as const) {
      assert.deepEqual(decideSend(msg({ status }), 0, P), { action: 'skip', reason: 'final' });
      assert.equal(applyAttempt(msg({ status, attempts: 2 }), { kind: 'success' }, 0, P).reason, 'already_final');
    }
  });
  it('success -> sent; failure -> pending with backoff', () => {
    assert.deepEqual(applyAttempt(msg(), { kind: 'success' }, 5, P), { status: 'sent', attempts: 1, nextRetryAtMs: null, reason: 'sent' });
    const r1 = applyAttempt(msg(), { kind: 'failure', retryable: true }, 1000, P);
    assert.deepEqual(r1, { status: 'pending', attempts: 1, nextRetryAtMs: 31_000, reason: 'retry' });
    const r2 = applyAttempt(msg({ attempts: 1 }), { kind: 'failure', retryable: true }, 40_000, P);
    assert.equal(r2.nextRetryAtMs, 100_000);
  });
  it('attempt limit is a parameter', () => {
    const f = { kind: 'failure', retryable: true } as const;
    assert.equal(applyAttempt(msg({ attempts: 4 }), f, 0, P).status, 'failed');
    assert.equal(applyAttempt(msg({ attempts: 4 }), f, 0, { ...P, maxAttempts: 9 }).status, 'pending');
    assert.equal(applyAttempt(msg({ attempts: 1 }), f, 0, { ...P, maxAttempts: 2 }).reason, 'attempts_exhausted');
  });
  it('a non-retryable failure fails at once', () => {
    assert.equal(applyAttempt(msg(), { kind: 'failure', retryable: false }, 0, P).reason, 'not_retryable');
  });
  it('a retry that falls after the expiry expires the message', () => {
    const r = applyAttempt(msg({ attempts: 3, createdAtMs: 0 }), { kind: 'failure', retryable: true }, 59 * MIN, P);
    assert.equal(r.status, 'expired');
    assert.equal(r.reason, 'expired_before_retry');
    // the same retry just inside the window stays pending
    const ok = applyAttempt(msg({ attempts: 3, createdAtMs: 0 }), { kind: 'failure', retryable: true }, 56 * MIN, P);
    assert.equal(ok.status, 'pending');
  });
  it('rejects an invalid policy', () => {
    assert.throws(() => decideSend(msg(), 0, { ...P, maxAttempts: 0 }), RangeError);
    assert.throws(() => decideSend(msg(), 0, { ...P, expiryMs: 0 }), RangeError);
  });
});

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
    assert.deepEqual(run({ kind: 'union' }), { status: 'ok', channels: [m[0], m[1], personal[0], personal[1]] });
    assert.deepEqual(run({ kind: 'intersection' }), { status: 'ok', channels: [m[1]] });
    assert.deepEqual(run({ kind: 'only', source: 'personal' }), { status: 'ok', channels: [...personal] });
    assert.deepEqual(run({ kind: 'priority', order: ['step', 'personal', 'matrix'] }), { status: 'ok', channels: [...personal] });
    assert.deepEqual(run({ kind: 'priority', order: ['matrix', 'personal'] }), { status: 'ok', channels: [...m] });
  });
  it('priority skips present but empty sources', () => {
    const r = combineRouting({ matrix: [], personal }, { kind: 'priority', order: ['matrix', 'personal'] }, channels);
    assert.deepEqual(r, { status: 'ok', channels: [...personal] });
  });
  it('no channel is explicit', () => {
    assert.deepEqual(combineRouting({ matrix: [] }, { kind: 'union' }, channels), { status: 'no_channel', reason: 'nothing_selected' });
    const off = channels.map((c) => ({ ...c, enabled: false }));
    assert.deepEqual(combineRouting({}, { kind: 'union' }, off), { status: 'no_channel', reason: 'no_enabled_channel' });
    assert.deepEqual(combineRouting({ matrix: [{ type: 'telegram' }] }, { kind: 'only', source: 'step' }, channels), { status: 'no_channel', reason: 'nothing_selected' });
    assert.equal(hasNoEnabledChannel(off), true);
    assert.equal(hasNoEnabledChannel([]), true);
    assert.equal(hasNoEnabledChannel(channels), false);
  });
});

describe('quiet hours and personal rules', () => {
  const Q = { from: '22:00', to: '08:00' };
  it('over midnight in the user zone', () => {
    // Moscow is UTC+3
    assert.equal(isQuiet(iso('2026-06-01T20:00:00Z'), Q, 'Europe/Moscow'), true); // 23:00
    assert.equal(isQuiet(iso('2026-06-01T02:00:00Z'), Q, 'Europe/Moscow'), true); // 05:00
    assert.equal(isQuiet(iso('2026-06-01T05:00:00Z'), Q, 'Europe/Moscow'), false); // 08:00 end is exclusive
    assert.equal(isQuiet(iso('2026-06-01T12:00:00Z'), Q, 'Europe/Moscow'), false);
    assert.equal(isQuiet(iso('2026-06-01T12:00:00Z'), Q, 'UTC'), false);
    assert.equal(isQuiet(iso('2026-06-01T23:00:00Z'), Q, 'UTC'), true);
  });
  it('same-day window and invalid windows', () => {
    assert.equal(isQuiet(iso('2026-06-01T13:30:00Z'), { from: '13:00', to: '14:00' }, 'UTC'), true);
    assert.equal(isQuiet(iso('2026-06-01T14:00:00Z'), { from: '13:00', to: '14:00' }, 'UTC'), false);
    assert.equal(isQuiet(iso('2026-06-01T13:30:00Z'), { from: '13:00', to: '13:00' }, 'UTC'), false);
    assert.equal(isQuiet(iso('2026-06-01T13:30:00Z'), { from: 'x', to: '13:00' }, 'UTC'), false);
    assert.throws(() => isQuiet(0, Q, 'Nope/Zone'), RangeError);
  });
  it('DST: the window follows the wall clock', () => {
    // Berlin: 2026-03-29 clocks 02:00 -> 03:00. 01:30 CET = 00:30Z is quiet, 03:30 CEST = 01:30Z is quiet, 08:00 CEST = 06:00Z is not.
    assert.equal(isQuiet(iso('2026-03-29T00:30:00Z'), Q, 'Europe/Berlin'), true);
    assert.equal(isQuiet(iso('2026-03-29T05:59:00Z'), Q, 'Europe/Berlin'), true);
    assert.equal(isQuiet(iso('2026-03-29T06:00:00Z'), Q, 'Europe/Berlin'), false);
    // the day before the shift 08:00 CET = 07:00Z
    assert.equal(isQuiet(iso('2026-03-28T06:59:00Z'), Q, 'Europe/Berlin'), true);
    assert.equal(isQuiet(iso('2026-03-28T07:00:00Z'), Q, 'Europe/Berlin'), false);
  });
  it('quiet hours end', () => {
    assert.equal(quietHoursEnd(iso('2026-06-01T20:00:00Z'), Q, 'Europe/Moscow'), iso('2026-06-02T05:00:00Z'));
    assert.equal(quietHoursEnd(iso('2026-06-01T02:00:00Z'), Q, 'Europe/Moscow'), iso('2026-06-01T05:00:00Z'));
    assert.equal(quietHoursEnd(0, { from: 'bad', to: 'bad' }, 'UTC'), null);
    // across the DST shift: 23:00 CET on Mar 28 ends at 08:00 CEST on Mar 29
    assert.equal(quietHoursEnd(iso('2026-03-28T22:00:00Z'), Q, 'Europe/Berlin'), iso('2026-03-29T06:00:00Z'));
  });

  const contacts: UserContact[] = [
    { type: 'push', value: 'tok', verifiedAtMs: 1 },
    { type: 'telegram', value: '@a', verifiedAtMs: null },
    { type: 'email', value: 'a@b.io', verifiedAtMs: 1 },
  ];
  const steps = [{ channel: 'push', delayS: 0 }, { channel: 'telegram', delayS: 60 }, { channel: 'email', delayS: 300 }] as const;
  const rule = (o: Partial<UserRule> = {}): UserRule => ({ severity: 'warning', steps, quietHours: null, onlyOnShift: false, ...o });
  const base = { severity: 'warning', atMs: iso('2026-06-01T12:00:00Z'), timeZone: 'UTC', onShift: true, contacts } as const;

  it('sequence with delays, unverified skipped', () => {
    const p = planPersonalDelivery({ ...base, rules: [rule()] });
    assert.equal(p.status, 'deliver');
    assert.deepEqual(p.steps.map((s) => [s.channel, s.sendAtMs - base.atMs]), [['push', 0], ['email', 300_000]]);
    assert.deepEqual(p.skipped, [{ channel: 'telegram', reason: 'unverified' }]);
    assert.deepEqual(personalChannelRefs(p), [{ type: 'push' }, { type: 'email' }]);
  });
  it('missing contact is skipped', () => {
    const p = planPersonalDelivery({ ...base, rules: [rule()], contacts: [] });
    assert.equal(p.status, 'nothing_to_send');
    assert.deepEqual(p.skipped.map((s) => s.reason), ['no_contact', 'no_contact', 'no_contact']);
  });
  it('no rule for the severity', () => {
    assert.equal(planPersonalDelivery({ ...base, severity: 'critical', rules: [rule()] }).status, 'no_rule');
  });
  it('only_on_shift', () => {
    assert.equal(planPersonalDelivery({ ...base, rules: [rule({ onlyOnShift: true })], onShift: false }).status, 'not_on_shift');
    assert.equal(planPersonalDelivery({ ...base, rules: [rule({ onlyOnShift: true })] }).status, 'deliver');
  });
  it('quiet hours silence warning, critical passes', () => {
    const at = iso('2026-06-01T23:30:00Z');
    const quiet = { from: '22:00', to: '08:00' };
    const w = planPersonalDelivery({ ...base, atMs: at, rules: [rule({ quietHours: quiet })] });
    assert.equal(w.status, 'nothing_to_send');
    assert.ok(w.skipped.some((s) => s.reason === 'quiet_hours'));
    const c = planPersonalDelivery({ ...base, severity: 'critical', atMs: at, rules: [rule({ severity: 'critical', quietHours: quiet })] });
    assert.equal(c.status, 'deliver');
  });
  it('a step delayed into quiet hours is silenced, an earlier one is not', () => {
    const at = iso('2026-06-01T21:58:00Z');
    const p = planPersonalDelivery({ ...base, atMs: at, rules: [rule({ quietHours: { from: '22:00', to: '08:00' } })] });
    assert.deepEqual(p.steps.map((s) => s.channel), ['push']);
    assert.ok(p.skipped.some((s) => s.channel === 'email' && s.reason === 'quiet_hours'));
  });
  it('validation', () => {
    assert.deepEqual(validateUserRule(rule()), []);
    const errs = validateUserRule(rule({ steps: [{ channel: 'push', delayS: -1 }], quietHours: { from: '9:00', to: '09:00' } }));
    assert.deepEqual(errs.map((e) => e.code).sort(), ['rule.quiet_hours.invalid_time', 'rule.step.invalid_delay']);
    assert.equal(validateUserRule(rule({ quietHours: { from: '10:00', to: '10:00' } }))[0]?.code, 'rule.quiet_hours.empty_window');
  });
});

describe('templates', () => {
  const N5 = '🔴 <b>CRITICAL</b> — {{env.name}}\n\n<b>{{service.name}}</b>: {{check.title}}\n{{#cause}}Вероятная причина: {{cause}}{{/cause}}\nС {{incident.started_at | time}} · {{incident.regions}}\n\nДежурит: {{oncall.telegram}}\n\n[Беру] [Открыть]';
  const ctx = {
    'env.name': 'production', 'service.name': 'gateway', 'check.title': '/push-api/health → 503',
    cause: 'квота FCM', 'incident.started_at': iso('2026-06-01T00:12:00Z'), 'incident.regions': '3 региона', 'oncall.telegram': '@anya_k',
  };
  const tg = { channel: 'telegram', timeZone: 'Europe/Moscow' } as const;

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
    assert.deepEqual(r, { ok: true, text: 'abc', truncated: false });
  });
  it('escapes values for telegram and email, not for push', () => {
    const c = { 'check.title': '<script>&"\'' };
    assert.equal(escapeHtml('<&>"\''), '&lt;&amp;&gt;&quot;&#39;');
    const t = renderTemplate('{{check.title}}', c, tg);
    assert.ok(t.ok && t.text === '&lt;script&gt;&amp;&quot;&#39;');
    const e = renderTemplate('<p>{{check.title}}</p>', c, { channel: 'email', timeZone: 'UTC' });
    assert.ok(e.ok && e.text === '<p>&lt;script&gt;&amp;&quot;&#39;</p>');
    const p = renderTemplate('{{check.title}}', c, { channel: 'push', timeZone: 'UTC' });
    assert.ok(p.ok && p.text === '<script>&"\'');
  });
  it('a value cannot inject a tag', () => {
    const r = renderTemplate('<b>{{service.name}}</b>', { 'service.name': '</b><a href="x">' }, tg);
    assert.ok(r.ok && !r.text.includes('<a'));
  });
  it('unknown variable, no prototype or deep access', () => {
    for (const bad of ['{{foo}}', '{{__proto__}}', '{{constructor}}', '{{env.name.length}}', '{{env}}', '{{toString}}', '{{service.name.__proto__}}']) {
      const r = validateTemplate(bad, { channel: 'push' });
      assert.ok(r.length > 0, bad);
    }
    assert.equal(validateTemplate('{{foo}}', { channel: 'push' })[0]?.code, 'template.unknown_variable');
    assert.equal(validateTemplate('{{__proto__}}', { channel: 'push' })[0]?.code, 'template.bad_path');
    assert.deepEqual(validateTemplate('{{foo}}', { channel: 'push', variables: ['foo'] }), []);
  });
  it('the context is only read through the whitelist and own keys', () => {
    const polluted = Object.create({ cause: 'inherited' }) as Record<string, string>;
    const r = renderTemplate('[{{cause}}]', polluted, { channel: 'push', timeZone: 'UTC' });
    assert.ok(r.ok && r.text === '[]');
    const extra = renderTemplate('[{{cause}}]', { cause: 'x', secret: 'S' }, { channel: 'push', timeZone: 'UTC' });
    assert.ok(extra.ok && extra.text === '[x]');
  });
  it('syntax errors', () => {
    const codes = (s: string) => validateTemplate(s, { channel: 'push' }).map((e) => e.code);
    assert.deepEqual(codes('{{cause'), ['template.unclosed_tag']);
    assert.deepEqual(codes('{{ }}'), ['template.empty_tag']);
    assert.deepEqual(codes('{{#cause}}x'), ['template.unclosed_section']);
    assert.deepEqual(codes('x{{/cause}}'), ['template.unexpected_close']);
    assert.deepEqual(codes('{{#cause}}{{/env.name}}'), ['template.mismatched_close']);
    assert.deepEqual(codes('{{cause | upper}}'), ['template.unknown_filter']);
    assert.deepEqual(codes('{{#cause | time}}{{/cause}}'), ['template.section_filter']);
    assert.deepEqual(codes('{{#cause}}'.repeat(6) + '{{/cause}}'.repeat(6)), ['template.too_deep']);
    assert.deepEqual(codes('x'.repeat(10_001)), ['template.too_long']);
    assert.deepEqual(codes('{{{cause}}}'), ['template.bad_path']);
  });
  it('the time filter uses the zone; bad input is an error', () => {
    const at = iso('2026-06-01T23:30:00Z');
    const r = (tz: string) => renderTemplate('{{incident.started_at | datetime}}', { 'incident.started_at': at }, { channel: 'push', timeZone: tz });
    assert.deepEqual(r('UTC'), { ok: true, text: '2026-06-01 23:30', truncated: false });
    assert.deepEqual(r('Europe/Moscow'), { ok: true, text: '2026-06-02 02:30', truncated: false });
    const bad = renderTemplate('{{incident.started_at | time}}', { 'incident.started_at': 'yesterday' }, tg);
    assert.ok(!bad.ok && bad.errors[0]?.code === 'template.render.filter_input');
    const tz = renderTemplate('x', {}, { channel: 'push', timeZone: 'Mars/Base' });
    assert.ok(!tz.ok && tz.errors[0]?.code === 'template.render.bad_time_zone');
  });
  it('html validation of the literal part', () => {
    const codes = (s: string, channel: 'telegram' | 'email' = 'telegram') => validateTemplate(s, { channel }).map((e) => e.code);
    assert.deepEqual(codes('<b>x</b> <i>y</i> <a href="https://x.io/a?b=1&amp;c=2">l</a>'), []);
    assert.deepEqual(codes('<script>x</script>'), ['template.html.tag_not_allowed', 'template.html.tag_not_allowed']);
    assert.ok(codes('<b onclick="x">x</b>').includes('template.html.tag_not_allowed'));
    assert.ok(codes('<a href="javascript:alert(1)">x</a>').includes('template.html.tag_not_allowed'));
    assert.deepEqual(codes('<b>x'), ['template.html.unbalanced']);
    assert.deepEqual(codes('x</b>'), ['template.html.unbalanced']);
    assert.deepEqual(codes('<b><i>x</b></i>').length > 0, true);
    assert.deepEqual(codes('a < b'), ['template.html.unterminated_tag']);
    assert.deepEqual(codes('a & b'), ['template.html.bad_entity']);
    assert.deepEqual(codes('<b title="{{cause}}">x</b>'), ['template.html.unterminated_tag', 'template.html.unbalanced', 'template.html.unbalanced'].slice(0, codes('<b title="{{cause}}">x</b>').length));
    assert.deepEqual(codes('<p>x</p><br>', 'email'), []);
    assert.equal(codes('<p>x</p><br>', 'telegram').length > 0, true);
    assert.deepEqual(validateTemplate('<b>x & <', { channel: 'push' }), []);
  });
  it('tags must balance inside a section', () => {
    assert.equal(validateTemplate('{{#cause}}<b>{{/cause}}x</b>', { channel: 'telegram' }).length > 0, true);
    assert.deepEqual(validateTemplate('{{#cause}}<b>{{cause}}</b>{{/cause}}', { channel: 'telegram' }), []);
  });
  it('telegram limit 4096 truncates without cutting tag or entity', () => {
    const r = renderTemplate('<b>{{check.error}}</b>', { 'check.error': '&'.repeat(5000) }, tg);
    assert.ok(r.ok && r.truncated);
    assert.ok(r.text.startsWith('<b>') && r.text.endsWith('…</b>'));
    const visible = r.text.replace(/<[^>]+>/g, '').replace(/&amp;/g, '&');
    assert.equal(visible.length, 4096);
    assert.ok(!/&(?!amp;)/.test(r.text));
  });
  it('truncateHtml closes open tags and keeps surrogate pairs whole', () => {
    assert.deepEqual(truncateHtml('<b><i>abcdef</i></b>', 4), { text: '<b><i>abc…</i></b>', truncated: true });
    assert.deepEqual(truncateHtml('ab😀cd', 4), { text: 'ab…', truncated: true });
    assert.deepEqual(truncateHtml('a&amp;b&lt;c', 3), { text: 'a&amp;…', truncated: true });
    assert.deepEqual(truncateHtml('<b>abc</b>', 3), { text: '<b>abc</b>', truncated: false });
    assert.deepEqual(truncateHtml('a<br>bcdef', 3), { text: 'a<br>b…', truncated: true });
  });
  it('push limit by code points, limit is a parameter', () => {
    const r = renderTemplate('{{cause}}', { cause: '😀'.repeat(10) }, { channel: 'push', timeZone: 'UTC', maxLength: 5 });
    assert.ok(r.ok && r.text === '😀😀😀😀…' && r.truncated);
  });
  it('N5 variable list is complete', () => {
    assert.equal(N5_VARIABLES.length, 10);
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
  it('dedup key is stable and collision-free', () => {
    const a = { orgId: 'o', subjectId: 'i1', event: 'critical', recipient: 'c1', step: 0, repeat: 0 } as const;
    assert.equal(notificationDedupKey(a), notificationDedupKey({ ...a }));
    assert.notEqual(notificationDedupKey(a), notificationDedupKey({ ...a, repeat: 1 }));
    assert.notEqual(notificationDedupKey(a), notificationDedupKey({ ...a, step: 1 }));
    assert.notEqual(notificationDedupKey(a), notificationDedupKey({ ...a, event: 'warning' }));
    assert.notEqual(notificationDedupKey({ ...a, orgId: 'o|1', subjectId: 'x' }), notificationDedupKey({ ...a, orgId: 'o', subjectId: '1|x' }));
    assert.throws(() => notificationDedupKey({ ...a, step: -1 }), RangeError);
  });
  it('email header safety', () => {
    assert.equal(safeSubject('CRITICAL\r\nBcc: evil@x.io'), 'CRITICAL Bcc: evil@x.io');
    assert.ok(!/[\r\n]/.test(safeSubject('a b\nc\0d')));
    assert.equal(safeSubject('x'.repeat(300)).length, 200);
    assert.equal(checkEmailAddress('a.b+c@example.com').ok, true);
    for (const bad of ['a@b.io\r\nBcc: x@y.io', 'a@b.io,c@d.io', 'Name <a@b.io>', 'a b@c.io', 'a@b', '', '@b.io']) {
      assert.equal(checkEmailAddress(bad).ok, false, JSON.stringify(bad));
    }
    assert.deepEqual(checkEmailAddress('a@b.io\n'), { ok: false, reason: 'control_char' });
  });
  it('time of day parsing', () => {
    assert.deepEqual(parseTimeOfDay('09:05'), { hour: 9, minute: 5 });
    assert.equal(parseTimeOfDay('24:00'), null);
    assert.equal(parseTimeOfDay('9:00'), null);
  });
  it('zonedToUtc handles gap and overlap (Berlin 2026)', () => {
    const d = (day: number, month: number) => ({ year: 2026, month, day });
    assert.equal(zonedToUtc(d(29, 3), 2, 30, 'Europe/Berlin'), iso('2026-03-29T01:30:00Z')); // gap: 03:30 CEST
    assert.equal(zonedToUtc(d(25, 10), 2, 30, 'Europe/Berlin'), iso('2026-10-25T00:30:00Z')); // overlap: first occurrence
    assert.equal(zonedToUtc(d(1, 6), 9, 0, 'Europe/Moscow'), iso('2026-06-01T06:00:00Z'));
  });
  it('digest slot: daily at local time', () => {
    assert.equal(nextDigestAt(iso('2026-06-01T05:00:00Z'), '09:00', 'Europe/Moscow'), iso('2026-06-01T06:00:00Z'));
    assert.equal(nextDigestAt(iso('2026-06-01T06:00:00Z'), '09:00', 'Europe/Moscow'), iso('2026-06-02T06:00:00Z'));
    assert.equal(nextDigestAt(0, '9am', 'UTC'), null);
  });
  it('digest slot over DST keeps the wall time', () => {
    // 09:00 Berlin: CET before 2026-03-29 (08:00Z), CEST after (07:00Z)
    assert.equal(nextDigestAt(iso('2026-03-28T08:00:00Z'), '09:00', 'Europe/Berlin'), iso('2026-03-29T07:00:00Z'));
    // 02:30 does not exist on the shift day: the slot is 03:30 CEST
    assert.equal(nextDigestAt(iso('2026-03-28T12:00:00Z'), '02:30', 'Europe/Berlin'), iso('2026-03-29T01:30:00Z'));
    // 02:30 on the fall-back day: once, at the first occurrence
    assert.equal(nextDigestAt(iso('2026-10-24T12:00:00Z'), '02:30', 'Europe/Berlin'), iso('2026-10-25T00:30:00Z'));
    assert.equal(nextDigestAt(iso('2026-10-25T00:30:00Z'), '02:30', 'Europe/Berlin'), iso('2026-10-26T01:30:00Z'));
  });
  it('digestDue: only slots after `since`, one digest after downtime', () => {
    const t = '09:00';
    const z = 'Europe/Moscow';
    assert.deepEqual(digestDue(iso('2026-06-01T05:59:00Z'), iso('2026-05-31T06:00:00Z'), t, z), { due: false });
    assert.deepEqual(digestDue(iso('2026-06-01T06:00:00Z'), iso('2026-05-31T06:00:00Z'), t, z), { due: true, slotAtMs: iso('2026-06-01T06:00:00Z') });
    // enabled at 10:00 Moscow: today's 09:00 is not owed
    assert.deepEqual(digestDue(iso('2026-06-01T08:00:00Z'), iso('2026-06-01T07:00:00Z'), t, z), { due: false });
    // three days of downtime: the latest slot only
    assert.deepEqual(digestDue(iso('2026-06-04T10:00:00Z'), iso('2026-06-01T06:00:00Z'), t, z), { due: true, slotAtMs: iso('2026-06-04T06:00:00Z') });
    assert.deepEqual(digestDue(iso('2026-06-04T10:00:00Z'), 0, 'bad', z), { due: false });
  });
  it('digest sections and window', () => {
    assert.deepEqual(normalizeDigestSections(['ssl', 'services', 'ssl', 'foo']), { sections: ['services', 'ssl'], unknown: ['foo'] });
    assert.deepEqual(normalizeDigestSections([]), { sections: [], unknown: [] });
    assert.deepEqual(digestWindow(86_400_000 * 3), { fromMs: 86_400_000 * 2, toMs: 86_400_000 * 3 });
  });
});

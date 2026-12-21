// T-392: the personal settings of X1 / M5 without the page: reading the answers, the draft of the rules editor, the HTTP source.
import { describe, expect, it, vi } from 'vitest';
import { ApiError, type useApi } from '../../app/public';
import { delaySeconds, draftOf, minutesText, writeOf, type Draft, type DraftStep } from './RulesCard';
import {
  createHttpProfileSource,
  parseDevices,
  parseRules,
  parseTelegramLink,
  rulesBody,
  telegramDeadline,
  TELEGRAM_LINK_MAX_MS,
  TELEGRAM_LINK_TTL_MS,
  type PersonalRules,
} from './source';

const RULE = { severity: 'critical', steps: [{ channel: 'push', delay_s: 0 }, { channel: 'telegram', delay_s: 90 }], quiet_hours: null, only_on_shift: false };
const DEVICE = { id: '0193b3a0-0000-7000-8000-0000000000d1', platform: 'ios', critical_allowed: true, last_seen_at: '2026-12-21T10:00:00Z' };
const LINK = `https://t.me/dozor_bot?start=${'A'.repeat(60)}`;

describe('parseRules', () => {
  it('reads the rules and the recovery switch; an answer without the switch is a server that does not know it', () => {
    expect(parseRules({ rules: [RULE], recovery: false })).toEqual({
      rules: [{ severity: 'critical', steps: [{ channel: 'push', delaySeconds: 0 }, { channel: 'telegram', delaySeconds: 90 }], quietHours: null, onlyOnShift: false }],
      recovery: false,
      unreadable: 0,
    });
    expect(parseRules({ rules: [RULE], recovery: true }).recovery).toBe(true);
    expect(parseRules({ rules: [RULE] }).recovery).toBeNull();
    // never read as a boolean when it is not one
    for (const value of ['false', 0, 1, null, {}]) expect(parseRules({ rules: [], recovery: value }).recovery).toBeNull();
  });

  it('keeps the time zone of quiet hours, so a save sends it back', () => {
    const read = parseRules({ rules: [{ ...RULE, quiet_hours: { from: '23:00', to: '07:00', timezone: 'Asia/Novosibirsk' } }] });
    expect(read.rules[0]?.quietHours).toEqual({ from: '23:00', to: '07:00', timezone: 'Asia/Novosibirsk' });
    expect(read.unreadable).toBe(0);
  });

  it.each([
    ['an unknown severity (left out)', { ...RULE, severity: 'info' }, 0],
    ['an unknown channel (shown)', { ...RULE, steps: [{ channel: 'sms', delay_s: 0 }] }, 1],
    ['a delay beyond the contract', { ...RULE, steps: [{ channel: 'push', delay_s: 86_401 }] }, 1],
    ['a negative delay', { ...RULE, steps: [{ channel: 'push', delay_s: -1 }] }, 1],
    ['a fractional delay', { ...RULE, steps: [{ channel: 'push', delay_s: 1.5 }] }, 1],
    ['no step', { ...RULE, steps: [] }, 1],
    ['a time that is no time', { ...RULE, quiet_hours: { from: '24:00', to: '07:00' } }, 1],
    ['a malformed rule (left out)', { nonsense: 1 }, 0],
  ])('counts %s as unreadable, so the editor stays closed', (_name, rule, shown) => {
    const read = parseRules({ rules: [rule] });
    expect(read.unreadable).toBe(1);
    expect(read.rules).toHaveLength(shown);
  });

  it('a second rule of the same severity is not this server: unreadable, the first is kept', () => {
    const read = parseRules({ rules: [RULE, { ...RULE, steps: [{ channel: 'email', delay_s: 0 }] }] });
    expect(read.rules).toHaveLength(1);
    expect(read.rules[0]?.steps[0]?.channel).toBe('push');
    expect(read.unreadable).toBe(1);
  });

  it('a non-list is an error', () => {
    expect(() => parseRules({})).toThrow();
    expect(() => parseRules(null)).toThrow();
    expect(() => parseRules({ rules: 'x' })).toThrow();
  });
});

describe('rulesBody', () => {
  it('is the contract shape; recovery only when given, the quiet time zone only when stored', () => {
    const rules = parseRules({ rules: [{ ...RULE, quiet_hours: { from: '22:00', to: '08:00' }, only_on_shift: true }] }).rules;
    expect(rulesBody({ rules })).toEqual({
      rules: [{ severity: 'critical', steps: [{ channel: 'push', delay_s: 0 }, { channel: 'telegram', delay_s: 90 }], quiet_hours: { from: '22:00', to: '08:00' }, only_on_shift: true }],
    });
    expect(rulesBody({ rules: [], recovery: false })).toEqual({ rules: [], recovery: false });
    const zoned = parseRules({ rules: [{ ...RULE, quiet_hours: { from: '22:00', to: '08:00', timezone: 'Asia/Omsk' } }] }).rules;
    expect(rulesBody({ rules: zoned })).toEqual({ rules: [{ ...RULE, quiet_hours: { from: '22:00', to: '08:00', timezone: 'Asia/Omsk' } }] });
  });
});

describe('the draft of the editor', () => {
  let n = 0;
  const key = (): number => { n += 1; return n; };
  const stored = (over: Partial<PersonalRules> = {}): PersonalRules => ({ ...parseRules({ rules: [RULE], recovery: true }), ...over });
  const step = (delayText: string): DraftStep => ({ key: key(), channel: 'push', delayText });

  it('an untouched draft sends back exactly what was stored (90 s stays 90 s), with the switch', () => {
    const result = writeOf(draftOf(stored(), key));
    expect('write' in result && rulesBody(result.write)).toEqual({ rules: [RULE], recovery: true });
  });

  it('a severity without a rule starts switched off with one push step and is not sent', () => {
    const draft = draftOf(stored(), key);
    expect(draft.rules.warning.own).toBe(false);
    expect(draft.rules.warning.steps.map((s) => [s.channel, s.delayText])).toEqual([['push', '0']]);
    expect(draft.rules.warning.from).toBe('00:00');
    const result = writeOf(draft);
    expect('write' in result && result.write.rules.map((r) => r.severity)).toEqual(['critical']);
  });

  it('switching a rule off removes it; switching the other on sends it', () => {
    const draft = draftOf(stored(), key);
    const next: Draft = { ...draft, rules: { critical: { ...draft.rules.critical, own: false }, warning: { ...draft.rules.warning, own: true, onlyOnShift: true } } };
    const result = writeOf(next);
    expect('write' in result && rulesBody(result.write)).toEqual({
      rules: [{ severity: 'warning', steps: [{ channel: 'push', delay_s: 0 }], quiet_hours: null, only_on_shift: true }],
      recovery: true,
    });
  });

  it('no recovery is sent when the server did not report it', () => {
    const result = writeOf(draftOf(stored({ recovery: null }), key));
    expect('write' in result && 'recovery' in result.write).toBe(false);
  });

  it('shows minutes: whole ones plainly, others to two decimals', () => {
    expect(minutesText(0)).toBe('0');
    expect(minutesText(60)).toBe('1');
    expect(minutesText(90)).toBe('1.5');
    expect(minutesText(100)).toBe('1.67');
    expect(minutesText(3600)).toBe('60');
  });

  it.each([
    ['0', 0],
    ['1', 60],
    ['1.5', 90],
    ['1,5', 90],
    [' 5 ', 300],
    ['60', 3600],
    ['0.01', 1],
  ])('reads %j minutes as %i seconds', (text, seconds) => {
    expect(delaySeconds(step(text))).toBe(seconds);
  });

  it.each(['', ' ', '-1', '60.01', '61', '100', '1.234', 'abc', 'NaN', 'Infinity', '1e1', '0x10', '1.5.1', '５'])('refuses %j', (text) => {
    expect(delaySeconds(step(text))).toBeNull();
  });

  it('every stored delay up to the limit is shown so that it reads back to exactly its seconds', () => {
    for (let seconds = 0; seconds <= 3600; seconds += 1) expect(delaySeconds(step(minutesText(seconds)))).toBe(seconds);
  });

  it('a stored delay over the Q-52 limit must be fixed before saving', () => {
    const draft = draftOf(stored({ rules: parseRules({ rules: [{ ...RULE, steps: [{ channel: 'push', delay_s: 7200 }] }] }).rules }), key);
    expect(draft.rules.critical.steps[0]?.delayText).toBe('120');
    const result = writeOf(draft);
    expect('errors' in result && Object.values(result.errors.steps)).toEqual(['delayInvalid']);
  });

  it('nothing is sent while a field is wrong; the errors name the field', () => {
    const draft = draftOf(stored(), key);
    const critical = draft.rules.critical;
    const bad: Draft = {
      ...draft,
      rules: { ...draft.rules, critical: { ...critical, steps: critical.steps.map((s, i) => (i === 1 ? { ...s, delayText: '61' } : s)), quiet: true, from: '22:00', to: '22:00' } },
    };
    const result = writeOf(bad);
    expect('errors' in result).toBe(true);
    if ('errors' in result) {
      expect(Object.values(result.errors.steps)).toEqual(['delayInvalid']);
      expect(result.errors.quiet.critical).toEqual({ to: 'quietSame' });
    }
    const badTime = writeOf({ ...bad, rules: { ...bad.rules, critical: { ...bad.rules.critical, steps: critical.steps, from: '7:00', to: '25:00' } } });
    expect('errors' in badTime && badTime.errors.quiet.critical).toEqual({ from: 'quietInvalid', to: 'quietInvalid' });
  });

  it('quiet hours that cross midnight are fine; the stored time zone goes back while they stay on', () => {
    const draft = draftOf(stored({ rules: parseRules({ rules: [{ ...RULE, quiet_hours: { from: '23:00', to: '07:00', timezone: 'Asia/Omsk' } }] }).rules }), key);
    const on = writeOf(draft);
    expect('write' in on && on.write.rules[0]?.quietHours).toEqual({ from: '23:00', to: '07:00', timezone: 'Asia/Omsk' });
    const off = writeOf({ ...draft, rules: { ...draft.rules, critical: { ...draft.rules.critical, quiet: false } } });
    expect('write' in off && off.write.rules[0]?.quietHours).toBeNull();
  });

  it('more steps than Q-52 allows (a rule of before the limit) are marked, never dropped in silence', () => {
    const steps = Array.from({ length: 12 }, (_, i) => ({ channel: 'email', delay_s: i * 60 }));
    const draft = draftOf(stored({ rules: parseRules({ rules: [{ ...RULE, steps }] }).rules }), key);
    expect(draft.rules.critical.steps).toHaveLength(12);
    const result = writeOf(draft);
    expect('errors' in result && Object.values(result.errors.steps)).toEqual(['stepsTooMany', 'stepsTooMany']);
  });
});

describe('parseDevices', () => {
  it('reads the devices; an unknown platform stays visible, a device without an id cannot be removed so it is left out', () => {
    expect(parseDevices([DEVICE, { ...DEVICE, id: 'x', platform: 'watch', last_seen_at: null }, { platform: 'ios' }])).toEqual([
      { id: DEVICE.id, platform: 'ios', criticalAllowed: true, lastSeenAt: Date.parse('2026-12-21T10:00:00Z') },
      { id: 'x', platform: 'watch', criticalAllowed: true, lastSeenAt: null },
    ]);
    expect(parseDevices([{ ...DEVICE, last_seen_at: 'garbage' }])[0]?.lastSeenAt).toBeNull();
    expect(parseDevices([])).toEqual([]);
  });

  it('a non-list is an error', () => {
    expect(() => parseDevices({ items: [DEVICE] })).toThrow();
    expect(() => parseDevices(null)).toThrow();
  });
});

describe('parseTelegramLink', () => {
  it('reads the link of the shared bot and its expiry', () => {
    expect(parseTelegramLink({ url: LINK, expires_at: '2026-12-21T10:10:00Z' })).toEqual({ url: LINK, expiresAt: Date.parse('2026-12-21T10:10:00Z') });
    expect(parseTelegramLink({ url: LINK, expires_at: 'soon' }).expiresAt).toBeNull();
  });

  it.each([
    ['javascript:alert(1)'],
    ['http://t.me/dozor_bot?start=abc'],
    ['https://t.me.evil.example/dozor_bot?start=abc'],
    ['https://evil.example/?start=abc'],
    ['https://t.me/dozor_bot?start=abc&x=1'],
    ['https://t.me/dozor_bot'],
    ['https://t.me/bot?start=abc'],
    [`https://t.me/dozor_bot?start=${'A'.repeat(65)}`],
    ['https://t.me/dozor_bot?start=a b'],
    ['https://t.me/dozor_bot?start=abc\n'],
  ])('never opens %j', (url) => {
    expect(() => parseTelegramLink({ url, expires_at: '2026-12-21T10:10:00Z' })).toThrow();
  });

  it('an answer without the link or the expiry is an error', () => {
    expect(() => parseTelegramLink({ url: LINK })).toThrow();
    expect(() => parseTelegramLink({ expires_at: '2026-12-21T10:10:00Z' })).toThrow();
  });

  it('the deadline: the server expiry when ahead of the clock, cut to its life; the fallback otherwise', () => {
    const now = Date.parse('2026-12-21T10:00:00Z');
    const at = (expiresAt: number | null): number => telegramDeadline({ url: LINK, expiresAt }, now);
    expect(at(now + 60_000)).toBe(now + 60_000);
    expect(at(null)).toBe(now + TELEGRAM_LINK_TTL_MS);
    expect(at(now)).toBe(now + TELEGRAM_LINK_TTL_MS);
    expect(at(now - 1)).toBe(now + TELEGRAM_LINK_TTL_MS);
    expect(at(now + TELEGRAM_LINK_MAX_MS)).toBe(now + TELEGRAM_LINK_MAX_MS);
    expect(at(now + TELEGRAM_LINK_MAX_MS + 1)).toBe(now + TELEGRAM_LINK_MAX_MS);
  });
});

interface Call { method?: string; path: string; body?: unknown; idempotencyKey?: string }

/** A stand-in of the ApiClient: records the request, then answers (runs the parser) or fails. */
function stubApi(answer: unknown, failure: Error | null = null) {
  const calls: Call[] = [];
  const api = {
    newIdempotencyKey: () => 'key-0001',
    request: vi.fn((options: Call & { parse: (raw: unknown) => unknown }) => {
      calls.push(options);
      if (failure !== null) return Promise.reject(failure);
      try { return Promise.resolve(options.parse(answer)); } catch (error) { return Promise.reject(error instanceof Error ? error : new Error('parse failed')); }
    }),
  };
  return { calls, source: createHttpProfileSource(api as unknown as ReturnType<typeof useApi>) };
}

describe('HTTP source', () => {
  it('PUTs the rules to the contract path and reads the answer back', async () => {
    const s = stubApi({ rules: [RULE], recovery: false });
    const rules = parseRules({ rules: [RULE] }).rules;
    await expect(s.source.saveRules({ rules, recovery: false })).resolves.toMatchObject({ recovery: false, unreadable: 0 });
    expect(s.calls[0]).toMatchObject({ method: 'PUT', path: '/me/notification-rules', body: { rules: [RULE], recovery: false } });
    expect(s.calls[0]?.idempotencyKey).toBeUndefined();
  });

  it('lists the devices and removes one by its encoded id', async () => {
    const list = stubApi([DEVICE]);
    await expect(list.source.loadDevices(new AbortController().signal)).resolves.toHaveLength(1);
    expect(list.calls[0]).toMatchObject({ path: '/me/devices' });
    const del = stubApi(undefined);
    await del.source.removeDevice('a/b');
    expect(del.calls[0]).toMatchObject({ method: 'DELETE', path: '/me/devices/a%2Fb' });
  });

  it('a device already gone (404) is what the person asked for; any other failure is not', async () => {
    await expect(stubApi(undefined, new ApiError({ code: 'not_found', status: 404, message: 'x' })).source.removeDevice('d')).resolves.toBeUndefined();
    await expect(stubApi(undefined, new ApiError({ code: 'internal', status: 500, message: 'x' })).source.removeDevice('d')).rejects.toBeInstanceOf(ApiError);
    await expect(stubApi(undefined, new ApiError({ code: 'forbidden', status: 403, message: 'x' })).source.removeDevice('d')).rejects.toBeInstanceOf(ApiError);
    await expect(stubApi(undefined, new TypeError('offline')).source.removeDevice('d')).rejects.toBeInstanceOf(TypeError);
  });

  it('asks for a Telegram link with an Idempotency-Key and refuses a link it would not open', async () => {
    const ok = stubApi({ url: LINK, expires_at: '2026-12-21T10:10:00Z' });
    await expect(ok.source.createTelegramLink(new AbortController().signal)).resolves.toMatchObject({ url: LINK });
    expect(ok.calls[0]).toMatchObject({ method: 'POST', path: '/me/telegram/link', idempotencyKey: 'key-0001' });
    await expect(stubApi({ url: 'javascript:alert(1)', expires_at: '2026-12-21T10:10:00Z' }).source.createTelegramLink(new AbortController().signal)).rejects.toBeDefined();
  });
});

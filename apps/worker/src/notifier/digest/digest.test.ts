// Unit tests of the scheduled sends (T-328): payload schemas and the reader, the ru/en texts, the once-only send and the company walk.
import { describe, expect, it } from 'vitest';
import { fakeQuery, fakeSystem, fakeTenant, memoryLogger } from '../core/fakes.test-support.ts';
import type { TenantRunner } from '../core/rows.ts';
import { OnceLog, versionOf } from './once-log.ts';
import { burnKey, digestKey, MAX_KEY_LENGTH, reminderKey, SEND_ONCE_SQL, sendOnce } from './once.ts';
import { CRITICAL_BURN_RULES, INTERIM_BURN_POLICY, WARNING_BURN_RULES } from './params.ts';
import { type DigestNotify, digestPayload, readScheduledMessage, shiftReminderPayload, sloBurnPayload } from './payload.ts';
import { digestTexts, shiftReminderTexts, sloBurnTexts } from './render.ts';
import { CompanyWalk } from './walker.ts';

const ORG = '01890000-0000-7000-8000-000000000001';
const ENV = '01890000-0000-7000-8000-000000000002';
const USER = '01890000-0000-7000-8000-000000000003';
const SCHEDULE = '01890000-0000-7000-8000-000000000004';
const SLO = '01890000-0000-7000-8000-000000000005';
const SLOT = Date.UTC(2026, 11, 9, 6, 0, 0);
const HOUR = 3_600_000;

const digestInput = (): Omit<DigestNotify, 'v' | 'source' | 'audience'> => ({
  date: '2026-12-09',
  slotAt: SLOT,
  timezone: 'Europe/Moscow',
  sections: ['services', 'infrastructure', 'ssl', 'alerts'],
  envs: [
    {
      envId: ENV,
      name: 'Production',
      services: { total: 11, down: 2, downNames: ['api', 'billing'] },
      infrastructure: { total: 3, down: 0, downNames: [] },
      ssl: { total: 4, attention: 2, entries: [{ host: 'auth.padelapp.club', daysLeft: 9, level: 'warning' }, { host: 'old.example', daysLeft: null, level: 'no_data' }] },
      alerts: { total: 4, critical: 1, open: 0 },
    },
  ],
  moreEnvs: 0,
  sloWarnings: [{ sloId: SLO, name: 'API availability', ruleId: 'x1-3d', windowMs: 72 * HOUR, factor: 1, rate: 1.42 }],
  moreSloWarnings: 0,
  sloSkipped: 0,
  sloUnavailable: false,
});

const x14 = CRITICAL_BURN_RULES.find((r) => r.id === 'x14-1h');
if (x14 === undefined) throw new Error('core lost the x14 rule');

const burnInput = () => ({
  audience: INTERIM_BURN_POLICY.audience,
  sloId: SLO,
  ruleId: x14.id,
  windowMs: x14.windowMs,
  factor: x14.factor,
  rate: 15.25,
  bad: 30,
  total: 400,
  bucketStart: SLOT,
  at: SLOT + 12 * 60_000,
});

describe('payloads', () => {
  it('the spec rules are the ones of BUSINESS_LOGIC 8', () => {
    expect(CRITICAL_BURN_RULES.map((r) => [r.id, r.windowMs, r.factor])).toEqual([
      ['x14-1h', HOUR, 14],
      ['x6-6h', 6 * HOUR, 6],
    ]);
    expect(WARNING_BURN_RULES.map((r) => [r.id, r.windowMs, r.factor])).toEqual([['x1-3d', 72 * HOUR, 1]]);
  });

  it('builders and the reader agree on all three sources', () => {
    const d = digestPayload(digestInput());
    const r = shiftReminderPayload({ userId: USER, scheduleId: SCHEDULE, layer: 'primary', shiftStart: SLOT + 24 * HOUR, remindAt: SLOT });
    const b = sloBurnPayload(burnInput());
    expect(readScheduledMessage('notify', JSON.parse(JSON.stringify(d)))).toEqual({ kind: 'digest', payload: d });
    expect(readScheduledMessage('notify', r)).toEqual({ kind: 'shift_reminder', payload: r });
    expect(readScheduledMessage('notify', b)).toEqual({ kind: 'slo_burn', payload: b });
    // another outbox kind, another source: not one of these
    expect(readScheduledMessage('webhook', d)).toBeNull();
    expect(readScheduledMessage('notify', { v: 1, source: 'incident' })).toBeNull();
    expect(readScheduledMessage('notify', null)).toBeNull();
  });

  it('the digest refuses what its writer could get wrong', () => {
    const base = digestInput();
    const env = base.envs[0];
    if (env === undefined) throw new Error('fixture');
    const bad: unknown[] = [
      { ...base, date: '2026-13-01' },
      { ...base, slotAt: Number.NaN },
      { ...base, sections: ['alerts', 'services'] },
      { ...base, sections: ['services', 'services'] },
      { ...base, sections: ['services', 'infrastructure', 'ssl'] },
      { ...base, envs: [{ ...env, services: { total: 1, down: 2, downNames: [] } }] },
      { ...base, envs: [{ ...env, services: { total: 3, down: 1, downNames: ['a', 'b'] } }] },
      { ...base, envs: [{ ...env, alerts: { total: 1, critical: 2, open: 0 } }] },
      { ...base, envs: [{ ...env, ssl: { total: 1, attention: 2, entries: [] } }] },
      { ...base, envs: [{ ...env, name: '' }] },
      { ...base, envs: [{ ...env, extra: 1 }] },
      { ...base, sloWarnings: [{ sloId: SLO, name: 'x', ruleId: 'x14-1h', windowMs: HOUR, factor: 14, rate: 20 }] },
      { ...base, moreEnvs: -1 },
      { ...base, sloSkipped: -1 },
      // unavailable SLO data and warnings at once: a contradiction
      { ...base, sloUnavailable: true },
      { ...base, sloWarnings: [], sloUnavailable: true, sloSkipped: 2 },
      { ...base, to: 'ops@example.test' },
    ];
    for (const input of bad) expect(() => digestPayload(input as Parameters<typeof digestPayload>[0])).toThrow();
    expect(readScheduledMessage('notify', { ...digestPayload(base), audience: 'admins' })).toBeNull();
  });

  it('the reminder and the burn alert refuse what does not fit', () => {
    expect(() => shiftReminderPayload({ userId: USER, scheduleId: SCHEDULE, layer: 'primary', shiftStart: SLOT, remindAt: SLOT })).toThrow();
    expect(() => shiftReminderPayload({ userId: 'x', scheduleId: SCHEDULE, layer: 'primary', shiftStart: SLOT + 1, remindAt: SLOT })).toThrow();
    const b = burnInput();
    for (const over of [
      { ruleId: 'x1-3d', windowMs: 72 * HOUR, factor: 1 },
      { factor: 13 },
      { windowMs: 6 * HOUR },
      { total: 0, bad: 0 },
      { bad: 401 },
      { at: SLOT + HOUR },
      { at: SLOT - 1 },
      { rate: Number.POSITIVE_INFINITY },
      { audience: 'everyone' },
    ]) {
      expect(() => sloBurnPayload({ ...b, ...over } as Parameters<typeof sloBurnPayload>[0])).toThrow();
    }
  });
});

describe('texts', () => {
  it('the digest in Russian (default) and English', () => {
    const d = digestPayload(digestInput());
    const ru = digestTexts(d, 'ru-RU');
    expect(ru.subject).toBe('Дайджест Dozor за 09.12.2026');
    expect(ru.text).toBe(
      [
        'Production — сводка за 09.12.2026',
        'Сервисы 9/11 · Инфраструктура 3/3',
        'Сервисы, не работают: api, billing',
        'SSL: auth.padelapp.club — 9 дн.; old.example — нет данных',
        'Алерты за 24 ч: 4 · критичных 1 · открытых 0',
        '',
        'SLO — бюджет ошибок сгорает быстрее нормы:',
        '- «API availability»: ×1,4 за 3 дня (порог ×1)',
      ].join('\n'),
    );
    const en = digestTexts(d, 'en');
    expect(en.subject).toBe('Dozor digest for 2026-12-09');
    expect(en.text).toContain('Services 9/11 · Infrastructure 3/3');
    expect(en.text).toContain('- "API availability": ×1.4 over 3 days (threshold ×1)');
  });

  it('the digest names the rest it does not list and a calm environment', () => {
    const base = digestInput();
    const d = digestPayload({
      ...base,
      envs: [{ envId: ENV, name: 'Stage‮x\n', services: { total: 9, down: 7, downNames: ['a', 'b', 'c', 'd', 'e'] }, infrastructure: { total: 0, down: 0, downNames: [] }, ssl: { total: 2, attention: 0, entries: [] }, alerts: { total: 0, critical: 0, open: 0 } }],
      moreEnvs: 3,
      sloWarnings: [],
    });
    const ru = digestTexts(d).text;
    // a bidi control is removed, a line break becomes nothing at the end of a one-line name
    expect(ru).toContain('Stagex — сводка');
    expect(ru).toContain('Сервисы, не работают: a, b, c, d, e и ещё 2');
    expect(ru).toContain('SSL: все 2 в норме');
    expect(ru).toContain('Ещё окружений: 3');
    expect(ru).not.toContain('SLO');
    expect(digestTexts(digestPayload({ ...base, envs: [], sections: [], sloWarnings: [] })).text).toBe('Окружений нет.');
  });

  it('the digest says when the SLOs were not all checked or could not be read', () => {
    const base = { ...digestInput(), envs: [], sections: [] };
    const skipped = digestPayload({ ...base, sloSkipped: 4 });
    expect(digestTexts(skipped).text.split('\n').at(-1)).toBe('SLO не проверены: 4');
    expect(digestTexts(skipped, 'en').text.split('\n').at(-1)).toBe('SLOs not checked: 4');
    const none = digestPayload({ ...base, sloWarnings: [], sloUnavailable: true });
    expect(digestTexts(none).text).toBe('Окружений нет.\n\nSLO: данные недоступны, предупреждения о бюджете ошибок не проверены.');
    expect(digestTexts(none, 'en').text).toContain('SLO: data unavailable, error budget warnings were not checked.');
  });

  it('the shift reminder in the recipient language and zone', () => {
    const reminder = shiftReminderPayload({ userId: USER, scheduleId: SCHEDULE, layer: 'secondary', shiftStart: SLOT, remindAt: SLOT - 24 * HOUR });
    const ru = shiftReminderTexts({ reminder, scheduleName: 'Backend', timeZone: 'Europe/Moscow', locale: null });
    expect(ru.subject).toBe('Напоминание: ваша смена дежурства начинается 2026-12-09 09:00 (Europe/Moscow, UTC+03:00)');
    expect(ru.text).toContain('Расписание: Backend');
    expect(ru.text).toContain('Слой: резервный');
    const en = shiftReminderTexts({ reminder, scheduleName: null, timeZone: 'Bad/Zone', locale: 'en' });
    expect(en.subject).toBe('Reminder: your on-call shift starts 2026-12-09 06:00 (UTC, UTC+00:00)');
    expect(en.text).toContain('Schedule: untitled');
    expect(en.text).toContain('Layer: secondary');
  });

  it('the burn alert', () => {
    const burn = sloBurnPayload(burnInput());
    const ru = sloBurnTexts({ burn, sloName: 'API', timeZone: 'Europe/Moscow', locale: undefined });
    expect(ru.subject).toBe('Critical: SLO «API» — бюджет ошибок сгорает ×15,3 за 1 ч');
    expect(ru.text).toContain('Порог: ×14 за 1 ч');
    expect(ru.text).toContain('Неудачных событий: 30 из 400');
    // the instant in the zone of the recipient (or of the company for a channel)
    expect(ru.text).toContain('2026-12-09 09:12 (Europe/Moscow, UTC+03:00)');
    const en = sloBurnTexts({ burn: sloBurnPayload({ ...burnInput(), ruleId: 'x6-6h', windowMs: 6 * HOUR, factor: 6, rate: 250.4 }), sloName: 'API', timeZone: 'Asia/Tokyo', locale: 'en' });
    expect(en.subject).toBe('Critical: SLO "API" — error budget burning ×250 over 6 h');
    expect(en.text).toContain('2026-12-09 15:12 (Asia/Tokyo, UTC+09:00)');
  });
});

describe('sendOnce', () => {
  const reminder = shiftReminderPayload({ userId: USER, scheduleId: SCHEDULE, layer: 'primary', shiftStart: SLOT, remindAt: SLOT - HOUR });

  it('locks the company, then writes the send and its outbox row in one statement', async () => {
    const { query, statements } = fakeQuery(() => SLOT, (sql) => (sql.includes('FOR KEY SHARE') ? [{ id: ORG }] : sql === SEND_ONCE_SQL ? [{ id: '17' }] : undefined));
    expect(await sendOnce(query, ORG, 'shift_reminder', 'k', reminder)).toBe('17');
    expect(statements.map((s) => s.sql)).toEqual(['SELECT id FROM orgs WHERE id = $1 FOR KEY SHARE', SEND_ONCE_SQL]);
    expect(statements[1]?.values).toEqual([ORG, 'shift_reminder', 'k', JSON.stringify(reminder)]);
    expect(SEND_ONCE_SQL).toContain('ON CONFLICT DO NOTHING');
  });

  it('nothing back: sent before; a company gone: nothing written', async () => {
    const before = fakeQuery(() => SLOT, (sql) => (sql.includes('FOR KEY SHARE') ? [{ id: ORG }] : undefined));
    expect(await sendOnce(before.query, ORG, 'shift_reminder', 'k', reminder)).toBeNull();
    const gone = fakeQuery(() => SLOT);
    expect(await sendOnce(gone.query, ORG, 'shift_reminder', 'k', reminder)).toBeNull();
    expect(gone.statements).toHaveLength(1);
  });

  it('refuses a bad key, a payload of another kind and an answer it cannot read', async () => {
    const { query } = fakeQuery(() => SLOT, (sql) => (sql.includes('FOR KEY SHARE') ? [{ id: ORG }] : [{ id: 17 }]));
    await expect(sendOnce(query, ORG, 'shift_reminder', '', reminder)).rejects.toThrow(RangeError);
    await expect(sendOnce(query, ORG, 'shift_reminder', 'x'.repeat(MAX_KEY_LENGTH + 1), reminder)).rejects.toThrow(RangeError);
    await expect(sendOnce(query, ORG, 'digest', 'k', reminder)).rejects.toThrow(TypeError);
    await expect(sendOnce(query, ORG, 'shift_reminder', 'k', reminder)).rejects.toThrow('no outbox id');
  });

  it('keys fit the column', () => {
    expect(digestKey('2026-12-09')).toBe('2026-12-09');
    const longest = reminderKey(SCHEDULE, 'secondary', USER, 8.64e15);
    expect(longest).toBe(`${SCHEDULE}:secondary:${USER}:8640000000000000`);
    expect(longest.length).toBeLessThanOrEqual(MAX_KEY_LENGTH);
    expect(burnKey(SLO, 'x14-1h', SLOT)).toBe(`${SLO}:x14-1h:${String(SLOT)}`);
  });
});

describe('CompanyWalk', () => {
  const ids = Array.from({ length: 5 }, (_, i) => `01890000-0000-7000-8000-00000000010${String(i)}`);
  const system = () => {
    const { query, statements } = fakeQuery(() => SLOT, (sql, values) => {
      if (!sql.startsWith('SELECT id FROM orgs')) return undefined;
      const after = String(values[0]);
      const limit = Number(values[1]);
      return ids.filter((id) => id > after).slice(0, limit).map((id) => ({ id }));
    });
    return { runner: fakeSystem(query), statements };
  };

  it('walks in batches with a cursor, sums counts, and skips a company that fails', async () => {
    const { runner, statements } = system();
    const logger = memoryLogger();
    const visited: string[] = [];
    const tenant = fakeTenant(fakeQuery(() => SLOT).query);
    const walk = new CompanyWalk('digest', { system: runner, app: tenant, logger, orgsPerTick: 2 }, (orgId, inScope) =>
      inScope(() => {
        visited.push(orgId);
        if (orgId === ids[1]) return Promise.reject(new Error('boom'));
        return Promise.resolve({ sent: 1 });
      }),
    );
    // a full batch leaves more for this pass; the short one at the end of the list does not
    expect(await walk.tick()).toEqual({ orgs: 2, failed: 1, counts: { sent: 1 }, complete: true, more: true });
    expect(await walk.tick()).toEqual({ orgs: 2, failed: 0, counts: { sent: 2 }, complete: true, more: true });
    expect(await walk.tick()).toEqual({ orgs: 1, failed: 0, counts: { sent: 1 }, complete: true, more: false });
    // the end of the list: the next tick starts at the beginning
    await walk.tick();
    expect(visited).toEqual([...ids, ids[0], ids[1]]);
    expect(statements.map((s) => s.values[0])).toEqual(['00000000-0000-0000-0000-000000000000', ids[1], ids[3], '00000000-0000-0000-0000-000000000000']);
    expect(logger.events()).toEqual(['digest.visit_failed', 'digest.visit_failed']);
    expect(logger.lines[0]?.fields).toEqual({ orgId: ids[1] });
    // every visit ran in the scope of its own company
    expect(tenant.orgs).toEqual(visited);
  });

  it('a visit may open several scopes of its company', async () => {
    const { runner } = system();
    const tenant = fakeTenant(fakeQuery(() => SLOT).query);
    const walk = new CompanyWalk('digest', { system: runner, app: tenant, logger: memoryLogger(), orgsPerTick: 1 }, async (_orgId, inScope) => {
      await inScope(() => Promise.resolve(1));
      return inScope(() => Promise.resolve({ sent: 1 }));
    });
    await walk.tick();
    expect(tenant.orgs).toEqual([ids[0], ids[0]]);
  });

  it('starts after startAfter; refuses one that is not an id', async () => {
    const { runner, statements } = system();
    const app = fakeTenant(fakeQuery(() => SLOT).query);
    const walk = new CompanyWalk('digest', { system: runner, app, logger: memoryLogger(), startAfter: ids[2] ?? 'x' }, () => Promise.resolve({}));
    expect(await walk.tick()).toMatchObject({ orgs: 2, more: false });
    expect(statements[0]?.values[0]).toBe(ids[2]);
    expect(() => new CompanyWalk('digest', { system: runner, app, logger: memoryLogger(), startAfter: 'x' }, () => Promise.resolve({}))).toThrow(RangeError);
  });

  it('a tick that left work behind is followed by the next one at once; the end of the list waits tickMs', async () => {
    const { runner } = system();
    const app = fakeTenant(fakeQuery(() => SLOT).query);
    const ticks: number[] = [];
    const started = Date.now();
    // one company per tick and a tick of an hour: the five companies are still visited at once, then the walk waits
    const walk = new CompanyWalk('digest', { system: runner, app, logger: memoryLogger(), orgsPerTick: 1, tickMs: 3_600_000 }, () => {
      ticks.push(Date.now() - started);
      return Promise.resolve({});
    });
    walk.start();
    for (let i = 0; i < 50 && ticks.length < 5; i += 1) await new Promise((resolve) => setTimeout(resolve, 10));
    await new Promise((resolve) => setTimeout(resolve, 50));
    await walk.stop();
    // ids 0..4 at once; the sixth tick (ids 0 again) is an hour away
    expect(ticks).toHaveLength(5);
    expect(ticks.every((ms) => ms < 1_000)).toBe(true);
  });

  it('stops starting companies when the budget is spent and goes on there next tick', async () => {
    const { runner } = system();
    let clock = 0;
    const visited: string[] = [];
    const walk = new CompanyWalk(
      'reminders',
      { system: runner, app: fakeTenant(fakeQuery(() => SLOT).query), logger: memoryLogger(), orgsPerTick: 5, budgetMs: 100, elapsed: () => clock },
      (orgId) => {
        visited.push(orgId);
        clock += 60;
        return Promise.resolve({});
      },
    );
    expect(await walk.tick()).toMatchObject({ orgs: 2, complete: false, more: true });
    expect(await walk.tick()).toMatchObject({ orgs: 2, complete: false, more: true });
    expect(await walk.tick()).toMatchObject({ orgs: 1, complete: true, more: false });
    expect(visited).toEqual(ids);
  });

  it('stop() ends the pass after the current company and waits for it', async () => {
    const { runner } = system();
    const visited: string[] = [];
    let release: () => void = () => undefined;
    const held = new Promise<void>((resolve) => {
      release = resolve;
    });
    let walk: CompanyWalk | null = null;
    const app: TenantRunner = { tenant: (orgId, _o, fn) => fn({ query: fakeQuery(() => SLOT).query }).then((r) => (orgId === ids[0] ? held.then(() => r) : r)) };
    walk = new CompanyWalk('slo_burn', { system: runner, app, logger: memoryLogger(), tickMs: 10 }, (orgId, inScope) =>
      inScope(() => {
        visited.push(orgId);
        return Promise.resolve({});
      }),
    );
    walk.start();
    await new Promise((resolve) => setTimeout(resolve, 20));
    const stopping = walk.stop();
    release();
    await stopping;
    expect(visited).toEqual([ids[0]]);
  });

  it('refuses bad numbers and names', () => {
    const { runner } = system();
    const app = fakeTenant(fakeQuery(() => SLOT).query);
    const visit = () => Promise.resolve({});
    expect(() => new CompanyWalk('Digest', { system: runner, app, logger: memoryLogger() }, visit)).toThrow(RangeError);
    for (const over of [{ tickMs: 0 }, { orgsPerTick: 1.5 }, { budgetMs: Number.NaN }]) {
      expect(() => new CompanyWalk('digest', { system: runner, app, logger: memoryLogger(), ...over }, visit)).toThrow(RangeError);
    }
  });
});

describe('OnceLog', () => {
  it('logs a permanent problem once per object and version; a new version is logged again', () => {
    const logger = memoryLogger();
    const once = new OnceLog(logger);
    expect(once.warn('reminders.schedule_problems', 'org:s1', 1000, { scheduleId: 's1' })).toBe(true);
    expect(once.warn('reminders.schedule_problems', 'org:s1', 1000, { scheduleId: 's1' })).toBe(false);
    expect(once.warn('reminders.schedule_problems', 'org:s1', 2000, { scheduleId: 's1' })).toBe(true);
    expect(once.warn('reminders.schedule_problems', 'org:s2', 1000, { scheduleId: 's2' })).toBe(true);
    expect(once.warn('slo_burn.slo_unreadable', 'org:s1', 1000, {})).toBe(true);
    expect(once.warn('slo_burn.slo_unreadable', 'org:s1', null, {})).toBe(true);
    expect(once.warn('slo_burn.slo_unreadable', 'org:s1', null, {})).toBe(false);
    expect(logger.lines.map((l) => l.level)).toEqual(['warn', 'warn', 'warn', 'warn', 'warn']);
  });

  it('is bounded: the oldest is forgotten first and logged again at its next pass', () => {
    const logger = memoryLogger();
    const once = new OnceLog(logger, 2);
    once.warn('e', 'a', null, {});
    once.warn('e', 'b', null, {});
    once.warn('e', 'c', null, {});
    expect(once.warn('e', 'b', null, {})).toBe(false);
    expect(once.warn('e', 'a', null, {})).toBe(true);
    expect(() => new OnceLog(logger, 0)).toThrow(RangeError);
    expect(versionOf(new Date(5))).toBe(5);
    expect(versionOf('2026-12-09')).toBeNull();
    expect(versionOf(new Date(Number.NaN))).toBeNull();
  });
});

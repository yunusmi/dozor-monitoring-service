import { describe, expect, it } from 'vitest';
import { components, NOW, OPEN_INCIDENT, PAST_INCIDENT, status } from '../test/fixtures';
import { formatDay, formatDuration, formatPercent, formatTime } from './format';
import { bannersOf, barsOf, componentView, dayKind, pastIncidents, upcomingMaintenance } from './page-model';

describe('banners (top of C1)', () => {
  it('operational: one quiet line, no accent', () => {
    expect(bannersOf(status('operational', NOW), NOW, 'ru')).toEqual([
      { kind: 'operational', tone: 'quiet', title: 'Все системы работают', body: null, meta: null },
    ]);
    expect(bannersOf(status('operational', NOW), NOW, 'en')[0]?.title).toBe('All systems operational');
  });

  it('outage: the open incident with the overall state, the latest update and its time (C1 "03:14 — ...")', () => {
    const [banner, ...rest] = bannersOf(status('outage', NOW), NOW, 'ru');
    expect(rest).toEqual([]);
    expect(banner).toMatchObject({ kind: 'incident', tone: 'problem', title: 'Частичный сбой: Оплата картой' });
    expect(banner?.body).toBe('03:14 — Мы нашли причину: недоступна основная база платежей.');
    expect(banner?.meta).toBe('Причина найдена · Начался 20 нояб, 03:11 UTC');
    expect(bannersOf(status('outage', NOW), NOW, 'en')[0]?.body).toMatch(/^3:14\sAM — /);
  });

  it('an open incident without updates still says something', () => {
    const quiet = { state: 'major_outage' as const, incidents: [{ ...OPEN_INCIDENT, updates: [] }], maintenance: [] };
    expect(bannersOf(quiet, NOW, 'ru')[0]).toMatchObject({ title: 'Серьёзный сбой: Оплата картой', body: 'Мы знаем о проблеме и уже разбираемся.' });
  });

  it('maintenance running now is a quiet banner; upcoming maintenance is listed separately', () => {
    const banners = bannersOf(status('maintenance', NOW), NOW, 'ru');
    expect(banners).toHaveLength(1);
    expect(banners[0]).toMatchObject({ kind: 'maintenance', tone: 'quiet', title: 'Плановые работы: Обновление API-шлюза' });
    const upcoming = upcomingMaintenance(status('maintenance', NOW), NOW, 'ru');
    expect(upcoming.map((item) => item.title)).toEqual(['Перенос базы']);
    expect(upcoming[0]?.when).toBe('22 нояб, 12:00 UTC — 22 нояб, 14:00 UTC');
  });

  it('a problem state without a published incident is shown with a generic text', () => {
    expect(bannersOf({ state: 'degraded', incidents: [], maintenance: [] }, NOW, 'en')[0]).toMatchObject({ kind: 'problem', tone: 'degraded', title: 'Degraded' });
  });
});

describe('components and the 90-day bar', () => {
  it('always draws 90 bars ending today, missing days as "none"', () => {
    const bars = barsOf([{ date: '2026-11-19', uptime: 100, state: 'operational' }], NOW, 'ru');
    expect(bars).toHaveLength(90);
    expect(bars.at(-1)).toMatchObject({ date: '2026-11-20', kind: 'none' });
    expect(bars.at(-2)).toMatchObject({ date: '2026-11-19', kind: 'up', label: '19 нояб: Работает, 100%' });
    expect(bars[0]?.date).toBe('2026-08-23');
  });

  it('maps day states: outages are down, degraded is degraded, no uptime is none', () => {
    expect(dayKind({ uptime: 90, state: 'major_outage' })).toBe('down');
    expect(dayKind({ uptime: 99, state: 'partial_outage' })).toBe('down');
    expect(dayKind({ uptime: 99.5, state: 'degraded' })).toBe('degraded');
    expect(dayKind({ uptime: null, state: 'maintenance' })).toBe('maintenance');
    expect(dayKind({ uptime: null, state: 'operational' })).toBe('none');
  });

  it('gives tone, state label, uptime and a text summary of the bar row', () => {
    const [payments, site, api] = components(NOW, true).map((component) => componentView(component, NOW, 'ru'));
    expect(payments).toMatchObject({ stateLabel: 'Частичный сбой', tone: 'problem', uptime: '99,71%' });
    expect(payments?.summary).toBe('История за 90 дней: со сбоем: 1 день, с деградацией: 1 день');
    expect(site).toMatchObject({ stateLabel: 'Деградация', tone: 'degraded' });
    expect(api).toMatchObject({ stateLabel: 'Работает', tone: 'quiet', uptime: '100%', summary: 'История за 90 дней: без сбоев' });
    expect(componentView(components(NOW, true)[0]!, NOW, 'en').summary).toBe('90-day history: outage on 1 day, degraded on 1 day');
  });
});

describe('past incidents', () => {
  it('lists resolved incidents only, with "date · duration · resolved"', () => {
    const list = pastIncidents([OPEN_INCIDENT, PAST_INCIDENT], 'ru');
    expect(list).toHaveLength(1);
    expect(list[0]).toMatchObject({ title: 'Уведомления', meta: '18 нояб · 42 мин · решено' });
    expect(list[0]?.updates[0]).toEqual({ time: '18 нояб, 10:42 UTC', state: 'Решено', message: 'Задержки писем устранены.' });
    expect(pastIncidents([PAST_INCIDENT], 'en')[0]?.meta).toBe('Nov 18 · 42 min · resolved');
  });
});

describe('formatting', () => {
  it('formats times, days, durations and percentages per language', () => {
    expect(formatTime('2026-11-20T15:04:00Z', 'ru')).toBe('15:04');
    expect(formatTime('2026-11-20T15:04:00Z', 'en')).toMatch(/^3:04\sPM$/);
    expect(formatDay('2026-05-03', 'ru')).toBe('3 мая');
    expect(formatDay('2026-11-18', 'en')).toBe('Nov 18');
    expect(formatDuration(30_000, 'ru')).toBe('меньше минуты');
    expect(formatDuration(65 * 60_000, 'ru')).toBe('1 ч 5 мин');
    expect(formatDuration((2 * 24 * 60 + 3 * 60 + 7) * 60_000, 'en')).toBe('2 d 3 h');
    expect(formatPercent(99.999, 'ru')).toBe('99,99%');
    expect(formatPercent(100, 'en')).toBe('100%');
  });
});

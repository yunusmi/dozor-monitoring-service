// T-340: the texts of a notice at send time: the recipient's language and zone, names read now, a notice about something gone cancelled.
import { describe, expect, it } from 'vitest';
import { type Answer, fakeQuery } from '../core/fakes.test-support.ts';
import { type Notice, type NoticeAbout, oncallSwapPayload, SWAP_EVENTS, type SwapEvent } from '../core/payload.ts';
import { digestPayload, shiftReminderPayload, sloBurnPayload } from '../digest/payload.ts';
import { noticeTexts } from './texts.ts';

const ORG = '0190a1b2-c3d4-7e5f-8a9b-000000000001';
const FROM = '0190a1b2-c3d4-7e5f-8a9b-0000000000a1';
const TO = '0190a1b2-c3d4-7e5f-8a9b-0000000000a2';
const SCHEDULE = '0190a1b2-c3d4-7e5f-8a9b-000000000004';
const SLO = '0190a1b2-c3d4-7e5f-8a9b-000000000005';
const CONTACT = '0190a1b2-c3d4-7e5f-8a9b-0000000000c1';
const CHANNEL = '0190a1b2-c3d4-7e5f-8a9b-0000000000d1';
// 2026-12-10 09:00 UTC
const STARTS = Date.UTC(2026, 11, 10, 9);
const HOUR = 3_600_000;

interface World {
  readonly locale?: string | null;
  readonly timeZone?: string;
  readonly member?: boolean;
  readonly schedule?: boolean;
  readonly slo?: boolean;
}

function answer(world: World = {}): Answer {
  return (sql, values) => {
    if (sql.includes('SELECT u.locale, u.timezone')) return world.member === false ? [] : [{ locale: world.locale ?? 'ru', timezone: world.timeZone ?? 'Europe/Moscow' }];
    if (sql.includes('SELECT u.id, u.name')) {
      const ids = Array.isArray(values[1]) ? values[1] : [];
      return [
        { id: FROM, name: 'Anna' },
        { id: TO, name: 'Boris' },
      ].filter((u) => ids.includes(u.id));
    }
    if (sql.includes('SELECT timezone FROM orgs')) return [{ timezone: 'Asia/Tokyo' }];
    if (sql.includes('FROM schedules')) return world.schedule === false ? [] : [{ name: 'Backend' }];
    if (sql.includes('FROM slos')) return world.slo === false ? [] : [{ name: 'API availability' }];
    return undefined;
  };
}

const swap = (event: SwapEvent, userId: string) =>
  oncallSwapPayload({ event, userId, requestId: SLO, scheduleId: SCHEDULE, fromUserId: FROM, toUserId: TO, startsAt: STARTS, endsAt: STARTS + 24 * HOUR });
const toPerson = (about: NoticeAbout, userId = TO): Notice => ({ v: 1, source: 'notice', parent: '1', key: 'k', channel: 'email', about, target: { type: 'contact', userId, contactId: CONTACT } });
const toChannel = (about: NoticeAbout): Notice => ({ v: 1, source: 'notice', parent: '1', key: 'k', channel: 'email', about, target: { type: 'channel', channelId: CHANNEL, address: 'ops@example.test' } });

async function texts(notice: Notice, world: World = {}) {
  const { query, statements } = fakeQuery(() => STARTS, answer(world));
  return { result: await noticeTexts(query, ORG, notice), statements };
}

const digest = digestPayload({ date: '2026-12-09', slotAt: STARTS, timezone: 'Europe/Moscow', sections: [], envs: [], moreEnvs: 0, sloWarnings: [], moreSloWarnings: 0, sloSkipped: 0, sloUnavailable: false });
const reminder = shiftReminderPayload({ userId: TO, scheduleId: SCHEDULE, layer: 'primary', shiftStart: STARTS, remindAt: STARTS - 24 * HOUR });
const burn = sloBurnPayload({ audience: 'critical_route', sloId: SLO, ruleId: 'x14-1h', windowMs: HOUR, factor: 14, rate: 20, bad: 30, total: 100, bucketStart: STARTS - HOUR + 60_000, at: STARTS });

describe('noticeTexts', () => {
  it('a swap request in Russian by default, in English for a person whose locale is exactly en, with the names, schedule and zone', async () => {
    const ru = await texts(toPerson(swap('oncall.swap.requested', TO)));
    expect(ru.result).toMatchObject({ status: 'send', subject: 'Запрос на обмен сменой от Anna', event: 'oncall.swap.requested', severity: 'warning' });
    if (ru.result.status !== 'send') throw new Error('cancelled');
    expect(ru.result.text).toContain('Расписание: Backend');
    expect(ru.result.text).toContain('(Europe/Moscow)');
    const en = await texts(toPerson(swap('oncall.swap.requested', TO)), { locale: 'en', timeZone: 'UTC' });
    expect(en.result).toMatchObject({ status: 'send', subject: 'Shift swap request from Anna' });
    if (en.result.status !== 'send') throw new Error('cancelled');
    expect(en.result.text).toContain('10 Dec 2026, 09:00 (UTC)');
    for (const locale of ['EN', 'de', null]) expect((await texts(toPerson(swap('oncall.swap.requested', TO)), { locale })).result).toMatchObject({ subject: 'Запрос на обмен сменой от Anna' });
  });

  it('accepted: the person who asked and the person asked read different subjects; each event has its own', async () => {
    const asker = await texts(toPerson(swap('oncall.swap.accepted', FROM), FROM));
    const asked = await texts(toPerson(swap('oncall.swap.accepted', TO), TO));
    expect(asker.result).toMatchObject({ subject: 'Обмен сменой принят: Boris дежурит вместо вас' });
    expect(asked.result).toMatchObject({ subject: 'Обмен сменой принят: вы дежурите вместо Anna' });
    const subjects = new Set<string>();
    for (const event of SWAP_EVENTS) {
      const userId = event === 'oncall.swap.requested' || event === 'oncall.swap.cancelled' ? TO : FROM;
      const { result } = await texts(toPerson(swap(event, userId), userId));
      if (result.status === 'send') subjects.add(result.subject);
    }
    expect(subjects.size).toBe(SWAP_EVENTS.length);
  });

  it('a person who left gets nothing; a swap or a reminder of a deleted schedule and a burn alert of a deleted SLO are cancelled', async () => {
    expect((await texts(toPerson(swap('oncall.swap.requested', TO)), { member: false })).result).toEqual({ status: 'cancel', reason: 'recipient_gone' });
    expect((await texts(toPerson(swap('oncall.swap.requested', TO)), { schedule: false })).result).toEqual({ status: 'cancel', reason: 'schedule_gone' });
    expect((await texts(toPerson(reminder), { schedule: false })).result).toEqual({ status: 'cancel', reason: 'schedule_gone' });
    expect((await texts(toChannel(burn), { slo: false })).result).toEqual({ status: 'cancel', reason: 'slo_gone' });
  });

  it('a company channel reads no person: Russian and the company zone', async () => {
    const { result, statements } = await texts(toChannel(burn), { locale: 'en' });
    expect(result).toMatchObject({ status: 'send', event: 'slo_burn', severity: 'critical' });
    if (result.status !== 'send') throw new Error('cancelled');
    expect(result.subject).toMatch(/^Critical: SLO «API availability»/);
    expect(result.text).toContain('Asia/Tokyo');
    expect(statements.some((s) => s.sql.includes('u.locale'))).toBe(false);
    const d = await texts(toChannel(digest));
    expect(d.result).toMatchObject({ status: 'send', subject: 'Дайджест Dozor за 09.12.2026', event: 'digest', severity: 'warning' });
  });

  it('subject, body and text agree: the text is the subject and the body (the digest with an empty line between)', async () => {
    const swapTexts = (await texts(toPerson(swap('oncall.swap.requested', TO)))).result;
    const digestTexts = (await texts(toChannel(digest))).result;
    if (swapTexts.status !== 'send' || digestTexts.status !== 'send') throw new Error('cancelled');
    expect(swapTexts.text).toBe(`${swapTexts.subject}\n${swapTexts.body}`);
    expect(swapTexts.body.startsWith('Расписание: Backend')).toBe(true);
    expect(digestTexts.body).toBe('Окружений нет.');
    expect(digestTexts.text).toBe(`${digestTexts.subject}\n\nОкружений нет.`);
  });

  it('a reminder and a burn alert to a person: their language and their zone', async () => {
    const r = await texts(toPerson(reminder), { locale: 'en', timeZone: 'America/New_York' });
    expect(r.result).toMatchObject({ status: 'send', event: 'shift_reminder', severity: 'warning' });
    if (r.result.status !== 'send') throw new Error('cancelled');
    expect(r.result.subject).toMatch(/^Reminder: your on-call shift starts 2026-12-10 04:00 \(America\/New_York/);
    expect(r.result.text).toContain('Schedule: Backend');
    const b = await texts(toPerson(burn), { locale: 'en', timeZone: 'UTC' });
    expect(b.result).toMatchObject({ status: 'send', severity: 'critical' });
    if (b.result.status !== 'send') throw new Error('cancelled');
    expect(b.result.subject).toMatch(/^Critical: SLO "API availability"/);
    expect(b.result.text).toContain('(UTC');
  });
});

import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { clockOf, durationOf, type IncidentMailFacts, incidentMailWords, mailValue, ruPlural, whenOf, zoneOr } from './index.ts';

const NOW = Date.UTC(2027, 0, 2, 11, 30);
const STARTED = Date.UTC(2027, 0, 2, 11, 12, 3);

const facts = (over: Partial<IncidentMailFacts> = {}): IncidentMailFacts => ({
  event: 'critical',
  locale: 'ru',
  audience: 'on_call',
  title: 'payments-api · http',
  serviceName: 'payments-api',
  envName: 'production',
  incidentNumber: 143,
  startedAtMs: STARTED,
  nowMs: NOW,
  timeZone: 'Europe/Moscow',
  reason: 'Приходит 503 вместо 200',
  hasLink: true,
  ...over,
});

describe('when: times in the zone of the recipient', () => {
  it('today, yesterday, a date, a date of another year; ru and en', () => {
    assert.equal(whenOf(STARTED, NOW, 'Europe/Moscow', 'ru'), 'сегодня в 14:12');
    assert.equal(whenOf(STARTED, NOW, 'Europe/Moscow', 'en'), 'today at 14:12');
    assert.equal(whenOf(STARTED - 86_400_000, NOW, 'Europe/Moscow', 'ru'), 'вчера в 14:12');
    assert.equal(whenOf(STARTED - 86_400_000, NOW, 'UTC', 'en'), 'yesterday at 11:12');
    assert.equal(whenOf(Date.UTC(2027, 0, 10, 9), NOW, 'UTC', 'ru'), '10 января в 09:00');
    assert.equal(whenOf(Date.UTC(2027, 0, 10, 9), NOW, 'UTC', 'en'), 'January 10 at 09:00');
    assert.equal(whenOf(Date.UTC(2026, 11, 20, 9), NOW, 'UTC', 'ru'), '20 декабря 2026 в 09:00');
    assert.equal(whenOf(Date.UTC(2026, 11, 20, 9), NOW, 'UTC', 'en'), 'December 20, 2026 at 09:00');
  });

  it('the local day decides "today": 23:30 UTC is tomorrow in Tokyo', () => {
    const late = Date.UTC(2027, 0, 1, 23, 30);
    assert.equal(whenOf(late, late, 'Asia/Tokyo', 'ru'), 'сегодня в 08:30');
    assert.equal(whenOf(late, Date.UTC(2027, 0, 1, 14), 'Asia/Tokyo', 'en'), 'January 2 at 08:30');
  });

  it('an unknown zone is UTC; the first known zone of a list wins', () => {
    assert.equal(zoneOr('Mars/Olympus', null, 'Asia/Tokyo'), 'Asia/Tokyo');
    assert.equal(zoneOr(undefined, ''), 'UTC');
    assert.equal(clockOf(STARTED, 'Mars/Olympus'), '11:12');
  });

  it('durations with the Russian plural', () => {
    assert.deepEqual([1, 2, 5, 11, 14, 21, 22, 25].map((n) => ruPlural(n, 'минута', 'минуты', 'минут')), ['минута', 'минуты', 'минут', 'минут', 'минут', 'минута', 'минуты', 'минут']);
    assert.equal(durationOf(14 * 60_000, 'ru'), '14 минут');
    assert.equal(durationOf(0, 'ru'), '1 минуту');
    assert.equal(durationOf(21 * 60_000, 'en'), '21 minutes');
    assert.equal(durationOf(65 * 60_000, 'ru'), '1 час 5 минут');
    assert.equal(durationOf(120 * 60_000, 'en'), '2 hours');
    assert.equal(durationOf(3 * 86_400_000, 'ru'), '3 дня');
    assert.equal(durationOf(Number.NaN, 'en'), '1 minute');
  });
});

describe('incidentMailWords (mails/ down, esc, up)', () => {
  it('keeps one incident subject across every stage in each language', () => {
    for (const locale of ['ru', 'en'] as const) {
      const expected = locale === 'ru' ? 'Инцидент: payments-api, production' : 'Incident: payments-api, production';
      for (const event of ['critical', 'warning', 'escalation', 'recovery'] as const) {
        const words = incidentMailWords(facts({ locale, event }));
        assert.equal(words.subject, expected);
        assert.ok(words.preheader.includes(words.badge.text));
      }
    }
  });

  it('a warning turning critical keeps the subject without an environment', () => {
    const warning = incidentMailWords(facts({ event: 'warning', envName: null }));
    const critical = incidentMailWords(facts({ event: 'critical', envName: null }));
    assert.equal(warning.subject, critical.subject);
    assert.notEqual(warning.heading, critical.heading);
  });

  it('down: the subject names the place, no number; the reason, the time in the zone, the button and why', () => {
    const w = incidentMailWords(facts());
    assert.equal(w.subject, 'Инцидент: payments-api, production');
    assert.ok(!w.subject.includes('143'));
    assert.equal(w.preheader, 'Сбой. Приходит 503 вместо 200, с 14:12');
    assert.deepEqual(w.badge, { text: 'Сбой', tone: 'danger' });
    assert.equal(w.heading, 'payments-api не отвечает');
    assert.deepEqual(w.lead, ['Приходит 503 вместо 200']);
    assert.deepEqual(w.facts, [
      { label: 'Началось', value: 'сегодня в 14:12' },
      { label: 'Окружение', value: 'production' },
      { label: 'Проверка', value: 'payments-api · http' },
    ]);
    assert.equal(w.button, 'Открыть инцидент');
    assert.equal(w.note, 'Взять инцидент можно на этой странице, в приложении или в Telegram');
    assert.equal(w.footer, 'Вы получили письмо, потому что сейчас ваша смена');
  });

  it('"Похоже, из-за" only with a cause the engine knows', () => {
    assert.deepEqual(incidentMailWords(facts({ likelyCause: 'postgres-main' })).lead, ['Приходит 503 вместо 200. Похоже, из-за postgres-main']);
    assert.deepEqual(incidentMailWords(facts({ likelyCause: 'postgres-main', reason: null, locale: 'en' })).lead, ['Likely because of postgres-main']);
    assert.ok(!JSON.stringify(incidentMailWords(facts())).includes('Похоже'));
    assert.deepEqual(incidentMailWords(facts({ reason: null })).lead, []);
    assert.equal(incidentMailWords(facts({ reason: null })).preheader, 'Сбой. С 14:12');
  });

  it('no link: no button and no note', () => {
    const w = incidentMailWords(facts({ hasLink: false }));
    assert.equal(w.button, null);
    assert.equal(w.note, null);
  });

  it('en, warning, a company channel', () => {
    const w = incidentMailWords(facts({ locale: 'en', event: 'warning', audience: 'channel', reason: 'certificate expires in 9 days' }));
    assert.equal(w.subject, 'Incident: payments-api, production');
    assert.deepEqual(w.badge, { text: 'Warning', tone: 'warning' });
    assert.equal(w.preheader, 'Warning. Certificate expires in 9 days, since 14:12');
    assert.equal(w.footer, 'This came because this address gets the alerts of the company');
  });

  it('escalation: how long nobody took it; recovery: from and to, who fixed it, how many more', () => {
    const esc = incidentMailWords(facts({ event: 'escalation', audience: 'escalation', nowMs: STARTED + 5 * 60_000 }));
    assert.equal(esc.subject, 'Инцидент: payments-api, production');
    assert.equal(esc.heading, 'payments-api не отвечает 5 минут');
    assert.equal(esc.footer, 'Вы получили письмо, потому что вы следующий в очереди');
    const up = incidentMailWords(facts({ event: 'recovery', audience: 'recovery', locale: 'en', resolvedAtMs: STARTED + 14 * 60_000, handledBy: 'Anya Kovaleva', alsoAffected: 2 }));
    assert.equal(up.subject, 'Incident: payments-api, production');
    assert.equal(up.preheader, 'Recovered. It was down for 14 minutes, from 14:12 to 14:26. Nothing to do');
    assert.deepEqual(up.lead, ['It was down for 14 minutes, from 14:12 to 14:26']);
    assert.deepEqual(up.facts, [
      { label: 'Environment', value: 'production' },
      { label: 'Handled by', value: 'Anya Kovaleva' },
      { label: 'Also affected', value: '2 more services' },
    ]);
    assert.equal(up.button, 'See what happened');
    // across midnight the dates are said too
    const long = incidentMailWords(facts({ event: 'recovery', audience: 'recovery', resolvedAtMs: STARTED + 86_400_000, nowMs: STARTED + 86_400_000 }));
    assert.deepEqual(long.lead, ['Не отвечал 24 часа, с 2 января 14:12 до 3 января 14:12']);
  });

  it('the pages of the admins keep their built-in subject', () => {
    const w = incidentMailWords(facts({ event: 'escalation_invalid', audience: 'admins' }));
    assert.ok(w.subject.startsWith('Копия политики эскалации инцидента #143 повреждена'));
    assert.equal(w.button, 'Открыть инцидент');
    assert.equal(incidentMailWords(facts({ event: 'round_invalid', audience: 'admins' })).button, null);
  });

  it('values are one safe line; a blank service name falls back to the title, then to the fallback title', () => {
    assert.equal(mailValue(' a\r\nb\u202e\u0000c '), 'a b c');
    assert.equal(mailValue('   '), null);
    assert.equal(mailValue('x'.repeat(400))?.length, 300);
    assert.equal(incidentMailWords(facts({ serviceName: ' ', title: 'API' })).heading, 'API не отвечает');
    assert.equal(incidentMailWords(facts({ serviceName: null, title: '\u0000', envName: null })).subject, 'Инцидент: без названия');
    assert.ok(!incidentMailWords(facts({ serviceName: 'a\r\nBcc: x@y' })).subject.includes('\n'));
  });
});

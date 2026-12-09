import { safeSubject } from '@dozor/core/notify';
import { checkSubject } from '@dozor/mailer/mailer';
import { describe, expect, it } from 'vitest';
import { loadUserLocale } from './load.ts';
import { SWAP_EVENTS } from './payload.ts';
import { builtInText, emailTexts, fallbackTitleOf, FALLBACK_TITLE, type MessageFacts, normaliseTemplate, subjectOf, templateContext, textLocaleOf, type SwapNoticeFacts, swapNoticeTexts } from './render.ts';

const facts = (over: Partial<MessageFacts> = {}): MessageFacts => ({
  event: 'critical',
  incidentNumber: 12,
  title: 'API down',
  severity: 'critical',
  envName: 'Production',
  serviceName: 'gateway',
  startedAtMs: Date.UTC(2026, 11, 5, 10, 0),
  timeZone: 'Europe/Berlin',
  ...over,
});

// Titles a tenant may write: controls, header injection, bidi, lone surrogates, encoded words, very long text, blanks only.
const NASTY = [
  '',
  ' ',
  '\r\n\t',
  'api\r\nBcc: attacker@example.test',
  'api\u0000\u0007\u001b[31m',
  'a\u0085b c d',
  'bidi‮evil⁦x⁩‎؜',
  'lone \ud800 high',
  'lone \udc00 low',
  '=?utf-8?q?hello=0D=0ABcc:_a=40example.test?=',
  '﻿bom first',
  '  nbsp　',
  '​',
  'x'.repeat(5000),
  '🔥'.repeat(300),
  ' '.repeat(199) + 'y'.repeat(10),
  'é'.repeat(400),
];

function randomTitle(seed: number): string {
  let state = seed;
  const next = (): number => {
    state = (state * 1103515245 + 12345) % 2 ** 31;
    return state;
  };
  const length = next() % 300;
  let out = '';
  for (let i = 0; i < length; i++) out += String.fromCharCode(next() % 0x10000);
  return out;
}

describe('subjects', () => {
  it('checkSubject(safeSubject(title)) is null for every title, also in a built subject', () => {
    const titles = [...NASTY, ...Array.from({ length: 2000 }, (_, i) => randomTitle(i + 1))];
    for (const title of titles) {
      expect(checkSubject(safeSubject(title))).toBeNull();
      for (const event of ['warning', 'critical', 'escalation', 'recovery', 'round_invalid', 'escalation_invalid'] as const) {
        expect(checkSubject(subjectOf(facts({ title, event })))).toBeNull();
        expect(subjectOf(facts({ title, event, incidentNumber: null }))).not.toBe('');
      }
    }
  });

  it('a subject never injects a header line', () => {
    const subject = subjectOf(facts({ title: 'api\r\nBcc: attacker@example.test' }));
    expect(subject).not.toMatch(/[\r\n]/);
    expect(subject).toBe('Критический инцидент #12: api Bcc: attacker@example.test');
  });

  it('a broken policy copy reads as such, not as an ordinary escalation', () => {
    const subject = subjectOf(facts({ event: 'escalation_invalid', incidentNumber: 7, title: 'gateway' }));
    expect(subject).toBe('Копия политики эскалации инцидента #7 повреждена, таймер эскалации остановлен, займитесь инцидентом вручную: gateway');
    expect(subject).not.toMatch(/^Эскалация/);
    expect(builtInText(facts({ event: 'escalation_invalid', incidentNumber: 7 }))).toContain('таймер эскалации остановлен');
  });

  it('an empty title gets the fallback title', () => {
    for (const title of ['', ' ', '\u0000\r\n', '‮⁦', '\ud800']) {
      expect(subjectOf(facts({ title }))).toBe(`Критический инцидент #12: ${FALLBACK_TITLE}`);
    }
    expect(subjectOf(facts({ title: 'x', event: 'recovery', incidentNumber: null }))).toBe('Восстановлено: x');
  });
});

describe('templates', () => {
  it('line ends are normalised to LF', () => {
    expect(normaliseTemplate('a\r\nb\rc\nd\r\n')).toBe('a\nb\nc\nd\n');
    expect(normaliseTemplate('')).toBe('');
  });

  it('renders the product variables and normalises CRLF of a stored template', () => {
    const texts = emailTexts(facts(), '<b>{{service.name}}</b> in {{env.name}}\r\nsince {{incident.started_at | time}}');
    expect(texts.html).toBe('<b>gateway</b> in Production\nsince 11:00');
    expect(texts.problems).toEqual([]);
  });

  it('an unrenderable template sends the built-in text and reports it', () => {
    for (const template of ['{{tenant.secret_variable}}', '<script>x</script>', '{{#service.name}}open', '   ']) {
      const texts = emailTexts(facts(), template);
      expect(texts.html).toBeUndefined();
      expect(texts.text).toBe(builtInText(facts()));
      expect(texts.problems).toContain('notifier.template_unrenderable');
    }
  });

  it('values are escaped in the html part', () => {
    const texts = emailTexts(facts({ serviceName: '<img src=x onerror=alert(1)>' }), '{{service.name}}');
    expect(texts.html).toBe('&lt;img src=x onerror=alert(1)&gt;');
  });

  it('the context holds only the fixed list of variables', () => {
    expect(Object.keys(templateContext(facts())).sort()).toEqual(['check.title', 'env.name', 'incident.id', 'incident.started_at', 'service.name']);
  });

  it('the built-in text has no control characters of the title', () => {
    expect(builtInText(facts({ serviceName: 'a\u0000b‮c' }))).not.toMatch(/[\u0000‮]/);
    expect(builtInText(facts())).toContain('Сервис: gateway');
  });
});

describe('locale of the built-in texts', () => {
  const EVENTS = ['warning', 'critical', 'escalation', 'recovery', 'round_invalid', 'escalation_invalid'] as const;

  it('en gives English for every event and ru gives Russian; the two differ', () => {
    for (const event of EVENTS) {
      const ru = subjectOf(facts({ event, locale: 'ru' }));
      const en = subjectOf(facts({ event, locale: 'en' }));
      expect(ru).toMatch(/[А-Яа-я]/u);
      expect(en).not.toMatch(/[А-Яа-я]/u);
      expect(en).toContain('API down');
      expect(en).not.toBe(ru);
    }
  });

  it('exact English subjects', () => {
    expect(subjectOf(facts({ locale: 'en' }))).toBe('Critical incident #12: API down');
    expect(subjectOf(facts({ event: 'recovery', locale: 'en' }))).toBe('Recovered #12: API down');
    expect(subjectOf(facts({ event: 'escalation_invalid', locale: 'en' }))).toBe(
      'Escalation policy copy of incident #12 is damaged, the escalation timer is stopped, handle the incident manually: API down',
    );
  });

  it('missing, null, unknown or malformed locale gives the Russian text, unchanged', () => {
    const russian = subjectOf(facts());
    expect(russian).toBe('Критический инцидент #12: API down');
    for (const locale of [undefined, null, '', 'ru', 'EN', 'en ', 'en-US', 'de', 'english', '\u0000']) {
      expect(subjectOf(facts({ locale }))).toBe(russian);
      expect(builtInText(facts({ locale }))).toBe(builtInText(facts()));
    }
  });

  it('textLocaleOf accepts only the exact en', () => {
    expect(textLocaleOf('en')).toBe('en');
    for (const value of ['ru', 'EN', undefined, null, 5, {}, ['en']]) expect(textLocaleOf(value)).toBe('ru');
  });

  it('English plain text has English labels, Russian keeps the old ones', () => {
    expect(builtInText(facts({ locale: 'en' }))).toBe(
      ['Critical incident #12: API down', 'Service: gateway', 'Environment: Production', 'Started: 2026-12-05T10:00:00.000Z'].join('\n'),
    );
    expect(builtInText(facts())).toBe(
      ['Критический инцидент #12: API down', 'Сервис: gateway', 'Окружение: Production', 'Начало: 2026-12-05T10:00:00.000Z'].join('\n'),
    );
  });

  it('the fallback title follows the locale and the English subject is never empty or unsafe', () => {
    expect(subjectOf(facts({ title: ' ', locale: 'en' }))).toBe(`Critical incident #12: ${fallbackTitleOf('en')}`);
    expect(fallbackTitleOf('ru')).toBe(FALLBACK_TITLE);
    for (const title of NASTY) for (const event of EVENTS) expect(checkSubject(subjectOf(facts({ title, event, locale: 'en' })))).toBeNull();
  });

  it('a tenant template renders the same whatever the locale', () => {
    const template = '<p>{{check.title}} in {{env.name}}</p>';
    const ru = emailTexts(facts({ locale: 'ru' }), template);
    const en = emailTexts(facts({ locale: 'en' }), template);
    expect(en.html).toBe(ru.html);
    expect(en.problems).toEqual(ru.problems);
    expect(en.subject).toBe('Critical incident #12: API down');
  });
});

describe('loadUserLocale', () => {
  const asking = (rows: Record<string, unknown>[]) => {
    const seen: unknown[][] = [];
    return { seen, query: (_sql: string, values?: readonly unknown[]) => {
        seen.push([...(values ?? [])]);
        return Promise.resolve(rows);
      },
    };
  };

  it('reads the locale of a member of the company', async () => {
    const q = asking([{ locale: 'en' }]);
    expect(await loadUserLocale(q.query, 'org-1', 'user-1')).toBe('en');
    expect(q.seen).toEqual([['org-1', 'user-1']]);
  });

  it('no row, a null or a non-string value gives null (the texts then stay Russian)', async () => {
    expect(await loadUserLocale(asking([]).query, 'o', 'u')).toBeNull();
    expect(await loadUserLocale(asking([{ locale: null }]).query, 'o', 'u')).toBeNull();
    expect(await loadUserLocale(asking([{ locale: 5 }]).query, 'o', 'u')).toBeNull();
  });
});

// T-260: the built-in texts of on-call swap notices, ru and en, in the recipient's zone.
const swapFacts = (over: Partial<SwapNoticeFacts> = {}): SwapNoticeFacts => ({
  event: 'oncall.swap.requested',
  toRequester: false,
  scheduleName: 'Primary',
  fromName: 'Anna',
  toName: 'Boris',
  startsAtMs: Date.UTC(2026, 11, 10, 9, 0),
  endsAtMs: Date.UTC(2026, 11, 11, 9, 0),
  timeZone: 'Europe/Moscow',
  ...over,
});

describe('swapNoticeTexts', () => {
  it('Russian by default: who asks, who takes over, the schedule and the shift in the zone of the recipient', () => {
    const t = swapNoticeTexts(swapFacts());
    expect(t.subject).toBe('Запрос на обмен сменой от Anna');
    expect(t.text.split('\n')).toEqual([
      'Запрос на обмен сменой от Anna',
      'Расписание: Primary',
      expect.stringMatching(/^Смена: 10 дек\. 2026 г\., 12:00 \(Europe\/Moscow\) — 11 дек\. 2026 г\., 12:00 \(Europe\/Moscow\)$/),
    ]);
  });

  it('English for locale en only; anything else is Russian', () => {
    expect(swapNoticeTexts(swapFacts({ locale: 'en' })).subject).toBe('Shift swap request from Anna');
    expect(swapNoticeTexts(swapFacts({ locale: 'en', timeZone: 'UTC' })).text).toContain('Shift: 10 Dec 2026, 09:00 (UTC)');
    for (const locale of ['EN', 'de', '', null, undefined]) expect(swapNoticeTexts(swapFacts({ locale })).subject).toMatch(/^Запрос/);
  });

  it('an accepted swap reads differently for the person who asked and the person who took it', () => {
    expect(swapNoticeTexts(swapFacts({ event: 'oncall.swap.accepted', toRequester: true })).subject).toBe('Обмен сменой принят: Boris дежурит вместо вас');
    expect(swapNoticeTexts(swapFacts({ event: 'oncall.swap.accepted', toRequester: false })).subject).toBe('Обмен сменой принят: вы дежурите вместо Anna');
    expect(swapNoticeTexts(swapFacts({ event: 'oncall.swap.accepted', toRequester: true, locale: 'en' })).subject).toBe(
      'Shift swap accepted: Boris is on call instead of you',
    );
  });

  it('every event has a distinct text in both languages, and every subject is one the mailer accepts', () => {
    for (const locale of ['ru', 'en']) {
      const subjects = SWAP_EVENTS.map((event) => swapNoticeTexts(swapFacts({ event, locale, toRequester: event !== 'oncall.swap.requested' })).subject);
      expect(new Set(subjects).size).toBe(SWAP_EVENTS.length);
      for (const subject of subjects) expect(() => checkSubject(subject)).not.toThrow();
    }
    expect(swapNoticeTexts(swapFacts({ event: 'oncall.swap.expired', toRequester: true })).subject).toBe('Запрос на обмен сменой истёк: смена началась, Boris не ответил(а)');
  });

  it('names: missing or blank becomes "участник"/"a member"; controls, bidi and line breaks never reach a line', () => {
    expect(swapNoticeTexts(swapFacts({ fromName: null })).subject).toBe('Запрос на обмен сменой от участник');
    expect(swapNoticeTexts(swapFacts({ fromName: ' \u0000 ', locale: 'en' })).subject).toBe('Shift swap request from a member');
    const nasty = swapNoticeTexts(swapFacts({ fromName: 'Eve\r\nBcc: x@y\u202e', scheduleName: 'P\nQ' }));
    expect(nasty.text.split('\n')).toHaveLength(3);
    expect(nasty.text).not.toMatch(/[\r\u202e]/);
    expect(() => checkSubject(nasty.subject)).not.toThrow();
    expect(swapNoticeTexts(swapFacts({ scheduleName: null })).text).toContain('Расписание: без названия');
    expect(swapNoticeTexts(swapFacts({ fromName: 'x'.repeat(5_000) })).subject.length).toBeLessThan(1_000);
  });

  it('a zone the runtime does not know falls back to UTC and says so', () => {
    expect(swapNoticeTexts(swapFacts({ timeZone: 'Mars/Olympus', locale: 'en' })).text).toContain('10 Dec 2026, 09:00 (UTC)');
  });
});

describe('swapNoticeTexts: one safe line per value (T-260 review m6)', () => {
  const LONE = /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/;

  it('line and paragraph separators never start a new line', () => {
    const t = swapNoticeTexts(swapFacts({ fromName: 'Eve\u2028Bcc: x@y', scheduleName: 'P\u2029Q' }));
    expect(t.text.split(/\r\n|[\n\r\u2028\u2029]/)).toHaveLength(3);
    expect(t.text).not.toMatch(/[\u2028\u2029]/);
    expect(t.text).toContain('Расписание: P Q');
    expect(swapNoticeTexts(swapFacts({ fromName: '\u2028\u2029', locale: 'en' })).subject).toBe('Shift swap request from a member');
  });

  it('the cut counts code points: an emoji at the limit stays whole, a lone surrogate never appears', () => {
    const name = `${'a'.repeat(999)}\u{1F600}tail`;
    const line = swapNoticeTexts(swapFacts({ scheduleName: name })).text.split('\n')[1] ?? '';
    expect(line).toBe(`Расписание: ${'a'.repeat(999)}\u{1F600}`);
    expect(line).not.toMatch(LONE);
    // a lone surrogate in the stored value itself is replaced, not passed on
    const lone = swapNoticeTexts(swapFacts({ scheduleName: 'x\uD83Dy', fromName: '\uDE00z' }));
    expect(lone.text).not.toMatch(LONE);
    expect(lone.subject).not.toMatch(LONE);
  });
});

import { BUILT_IN_EVENTS, BUILT_IN_WORDS, builtInSubject, builtInText as coreBuiltInText, safeSubject } from '@dozor/core/notify';
import { checkSubject } from '@dozor/mailer/mailer';
import { describe, expect, it } from 'vitest';
import { personErrorText } from '../../checks/result.ts';
import { pushTexts } from '../push/sender.ts';
import { builtInHtml, telegramText } from '../telegram/format.ts';
import { MAX_VALUE_LENGTH } from './params.ts';
import { loadUserLocale } from './load.ts';
import { MESSAGE_EVENTS, SWAP_EVENTS } from './payload.ts';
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
    expect(Object.keys(templateContext(facts())).sort()).toEqual(['check.error', 'check.title', 'env.name', 'incident.id', 'incident.started_at', 'service.name']);
  });

  it('the built-in text has no control characters of the title', () => {
    expect(builtInText(facts({ serviceName: 'a\u0000b‮c' }))).not.toMatch(/[\u0000‮]/);
    expect(builtInText(facts())).toContain('Сервис: gateway');
  });
});

// T-431: {{check.error}} is the last failure of the incident as a person reads it (checks/result.ts personErrorText), rendered by the
// same renderer, limits and escaping as every other variable.
describe('{{check.error}} (T-431)', () => {
  const TEMPLATE = 'Ошибка: {{check.error}}.';
  const html = (over: Partial<MessageFacts>, template = TEMPLATE): string | undefined => emailTexts(facts(over), template).html;

  it('a denial is the words of the recipient language, by the kind of the check', () => {
    expect(html({ checkError: 'auth_failed', checkKind: 'k8s' })).toBe('Ошибка: доступ запрещён (401): проверьте или обновите токен.');
    expect(html({ checkError: 'auth_failed', checkKind: 'k8s', locale: 'en' })).toBe('Ошибка: access denied (401): check or renew the token.');
    expect(html({ checkError: 'forbidden', checkKind: 'node', locale: 'en' })).toBe('Ошибка: access denied (403): the token has no permission.');
    expect(html({ checkError: 'forbidden', checkKind: 'rabbitmq', locale: 'en' })).toBe('Ошибка: access denied: the account has no permission.');
    // the params of the stored error stay as data
    expect(html({ checkError: 'auth_failed (host=db.example.com)', checkKind: 'postgres' })).toBe(
      'Ошибка: доступ запрещён: проверьте или обновите учётные данные (host=db.example.com).',
    );
    // a check that is gone has no kind: the words of the token kinds
    expect(html({ checkError: 'forbidden', checkKind: null })).toBe('Ошибка: доступ запрещён (403): у токена нет прав.');
    expect(html({ checkError: 'forbidden' })).toBe('Ошибка: доступ запрещён (403): у токена нет прав.');
  });

  it('translates the stable agent update code for a recipient', () => {
    expect(personErrorText('agent_update_required', 'http', 'ru')).toContain('обновите агента');
    expect(personErrorText('agent_update_required', 'http', 'en')).toContain('update the agent');
  });

  it('uses the recipient language for numeric HTTP incidents and template variables', () => {
    const detail = 'значение 57, ожидалось не больше 50';
    const message = facts({ title: 'Orders: ' + detail, checkKind: 'http', checkError: detail, locale: 'en' });
    expect(subjectOf(message)).toContain('Orders: value 57, expected at most 50');
    expect(builtInText(message)).toContain('Orders: value 57, expected at most 50');
    expect(templateContext(message)['check.error']).toBe('value 57, expected at most 50');
    expect(subjectOf({ ...message, locale: 'ru' })).toContain(detail);
  });

  it('a recipient without a language or with another one reads Russian; the context is exactly personErrorText', () => {
    for (const locale of [undefined, null, '', 'EN', 'de', 'ru']) {
      expect(html({ checkError: 'auth_failed', checkKind: 'redis', locale })).toBe('Ошибка: доступ запрещён: проверьте или обновите учётные данные.');
    }
    for (const [error, kind, locale] of [
      ['auth_failed', 'kafka', 'en'],
      ['forbidden (namespace=prod)', 'k8s', 'ru'],
      ['HTTP 503', 'http', 'en'],
    ] as const) {
      expect(templateContext(facts({ checkError: error, checkKind: kind, locale }))['check.error']).toBe(personErrorText(error, kind, locale));
    }
  });

  it('any other stored error is rendered as stored, in every language', () => {
    for (const error of ['HTTP 503', 'timeout 5000 ms', 'dial_failed (dial_reason=refused)', 'auth_failed: in a longer text', 'forbidden (', 'AUTH_FAILED']) {
      for (const locale of ['ru', 'en']) expect(html({ checkError: error, checkKind: 'k8s', locale })).toBe(`Ошибка: ${error}.`);
    }
  });

  it('empty when the incident has no failing result: no value, a section on it is left out', () => {
    for (const checkError of [undefined, null, '']) {
      expect(templateContext(facts({ checkError }))['check.error']).toBe(checkError === '' ? '' : null);
      expect(html({ checkError })).toBe('Ошибка: .');
      expect(html({ checkError }, '{{#check.error}}Ошибка: {{check.error}}. {{/check.error}}{{check.title}}')).toBe('API down');
    }
    expect(html({ checkError: 'HTTP 503' }, '{{#check.error}}Ошибка: {{check.error}}. {{/check.error}}{{check.title}}')).toBe('Ошибка: HTTP 503. API down');
  });

  // The same value as {{check.error}} and as {{check.title}} renders the same in every channel: the error has no path of its own.
  it('bounded and escaped per channel exactly like check.title', () => {
    const values = [...NASTY, '<img src=x onerror=alert(1)>', '<b>&amp;</b> "q" \'a\'', '{{check.title}}', 'ok\u2028Bcc: x@y', 'x'.repeat(MAX_VALUE_LENGTH + 1), 'я'.repeat(5_000)];
    for (const value of values) {
      const asError = facts({ checkError: value, checkKind: 'k8s', title: 'other' });
      const asTitle = facts({ title: value });
      const email = (f: MessageFacts, name: string) => {
        const t = emailTexts(f, `E: {{${name}}}`);
        return [t.html, t.problems];
      };
      const telegram = (f: MessageFacts, name: string) => {
        const t = telegramText(f, `E: <b>{{${name}}}</b>`);
        return [t.text, t.problems];
      };
      const push = (f: MessageFacts, name: string) => {
        const t = pushTexts(f, `E: {{${name}}}`);
        return [t.body, t.problems];
      };
      expect(email(asError, 'check.error')).toEqual(email(asTitle, 'check.title'));
      expect(telegram(asError, 'check.error')).toEqual(telegram(asTitle, 'check.title'));
      expect(push(asError, 'check.error')).toEqual(push(asTitle, 'check.title'));
    }
  });

  it('escaped in the HTML of email and Telegram; a long error is cut and reported by code, never by value', () => {
    expect(html({ checkError: '<img src=x onerror=alert(1)>' })).toBe('Ошибка: &lt;img src=x onerror=alert(1)&gt;.');
    const telegram = telegramText(facts({ checkError: '<a href="x">y</a> & z' }), '<b>{{check.error}}</b>');
    expect(telegram.text).not.toContain('<a');
    expect(telegram.text).toContain('&lt;a href=');
    expect(telegram.text).toContain('&amp; z');
    const long = `HTTP 503 ${'s'.repeat(5_000)}`;
    const texts = emailTexts(facts({ checkError: long }), '{{check.error}}');
    expect(texts.problems).toContain('template.render.value_cut');
    expect(Array.from(texts.html ?? '').length).toBeLessThanOrEqual(MAX_VALUE_LENGTH + 1);
    expect(texts.html?.startsWith('HTTP 503 sss')).toBe(true);
    expect(JSON.stringify(texts.problems)).not.toContain('sss');
  });

  it('the built-in texts do not change with the error (it is a template variable only)', () => {
    for (const event of MESSAGE_EVENTS) {
      for (const locale of ['ru', 'en'] as const) {
        const without = facts({ event, locale });
        const withError = facts({ event, locale, checkError: 'auth_failed', checkKind: 'k8s' });
        expect([subjectOf(withError), builtInText(withError), builtInHtml(withError), pushTexts(withError, null)]).toEqual([
          subjectOf(without),
          builtInText(without),
          builtInHtml(without),
          pushTexts(without, null),
        ]);
      }
    }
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
      'The escalation policy copy of incident #12 is corrupted, the escalation timer has stopped, handle the incident manually: API down',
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

// T-334: the built-in texts moved to core (notify/builtin.ts). This snapshot was taken from the worker BEFORE the move, for every
// event and locale and for the facts that change the text (no number, no service/environment/start, a blank, a hostile and a long
// title); every channel's built-in output (email subject and text, the Telegram HTML, the push title and body) must stay as it was.
interface BuiltInOutput {
  readonly subject: string;
  readonly text: string;
  readonly telegram: string;
  readonly pushBody: string;
}

const S40 = 's'.repeat(40);

const EXPECTED_BUILT_IN: Readonly<Record<'ru' | 'en', Readonly<Record<string, BuiltInOutput>>>> = {
  ru: {
    'warning/full': {
      subject: 'Предупреждение #12: API down',
      text: 'Предупреждение #12: API down\nСервис: gateway\nОкружение: Production\nНачало: 2026-12-05T10:00:00.000Z',
      telegram: '<b>Предупреждение #12: API down</b>\nСервис: gateway\nОкружение: Production\nНачало: 2026-12-05T10:00:00.000Z',
      pushBody: 'Сервис: gateway\nОкружение: Production\nНачало: 2026-12-05T10:00:00.000Z',
    },
    'warning/sparse': {
      subject: 'Предупреждение: API down',
      text: 'Предупреждение: API down',
      telegram: '<b>Предупреждение: API down</b>',
      pushBody: '',
    },
    'warning/blank': {
      subject: 'Предупреждение #12: без названия',
      text: 'Предупреждение #12: без названия\nСервис: gateway\nОкружение: Production\nНачало: 2026-12-05T10:00:00.000Z',
      telegram: '<b>Предупреждение #12: без названия</b>\nСервис: gateway\nОкружение: Production\nНачало: 2026-12-05T10:00:00.000Z',
      pushBody: 'Сервис: gateway\nОкружение: Production\nНачало: 2026-12-05T10:00:00.000Z',
    },
    'warning/hostile': {
      subject: 'Предупреждение #7: api Bcc: x@y <b>&"\'',
      text: 'Предупреждение #7: api Bcc: x@y <b>&"\'\nСервис: a b c<i>\nОкружение: P&Q\nНачало: 2026-12-05T10:00:00.000Z',
      telegram: '<b>Предупреждение #7: api Bcc: x@y &lt;b&gt;&amp;&quot;&#39;</b>\nСервис: a b c&lt;i&gt;\nОкружение: P&amp;Q\nНачало: 2026-12-05T10:00:00.000Z',
      pushBody: 'Сервис: a b c<i>\nОкружение: P&Q\nНачало: 2026-12-05T10:00:00.000Z',
    },
    'warning/long': {
      subject: 'Предупреждение #12: ' + 'Ж'.repeat(179) + '…',
      text: 'Предупреждение #12: ' + 'Ж'.repeat(179) + '…\nСервис: ' + S40 + '\nОкружение: Production\nНачало: 2026-12-05T10:00:00.000Z',
      telegram: '<b>Предупреждение #12: ' + 'Ж'.repeat(179) + '…</b>\nСервис: ' + S40 + '\nОкружение: Production\nНачало: 2026-12-05T10:00:00.000Z',
      pushBody: 'Сервис: ' + S40 + '\nОкружение: Production\nНачало: 2026-12-05T10:00:00.000Z',
    },
    'critical/full': {
      subject: 'Критический инцидент #12: API down',
      text: 'Критический инцидент #12: API down\nСервис: gateway\nОкружение: Production\nНачало: 2026-12-05T10:00:00.000Z',
      telegram: '<b>Критический инцидент #12: API down</b>\nСервис: gateway\nОкружение: Production\nНачало: 2026-12-05T10:00:00.000Z',
      pushBody: 'Сервис: gateway\nОкружение: Production\nНачало: 2026-12-05T10:00:00.000Z',
    },
    'critical/sparse': {
      subject: 'Критический инцидент: API down',
      text: 'Критический инцидент: API down',
      telegram: '<b>Критический инцидент: API down</b>',
      pushBody: '',
    },
    'critical/blank': {
      subject: 'Критический инцидент #12: без названия',
      text: 'Критический инцидент #12: без названия\nСервис: gateway\nОкружение: Production\nНачало: 2026-12-05T10:00:00.000Z',
      telegram: '<b>Критический инцидент #12: без названия</b>\nСервис: gateway\nОкружение: Production\nНачало: 2026-12-05T10:00:00.000Z',
      pushBody: 'Сервис: gateway\nОкружение: Production\nНачало: 2026-12-05T10:00:00.000Z',
    },
    'critical/hostile': {
      subject: 'Критический инцидент #7: api Bcc: x@y <b>&"\'',
      text: 'Критический инцидент #7: api Bcc: x@y <b>&"\'\nСервис: a b c<i>\nОкружение: P&Q\nНачало: 2026-12-05T10:00:00.000Z',
      telegram: '<b>Критический инцидент #7: api Bcc: x@y &lt;b&gt;&amp;&quot;&#39;</b>\nСервис: a b c&lt;i&gt;\nОкружение: P&amp;Q\nНачало: 2026-12-05T10:00:00.000Z',
      pushBody: 'Сервис: a b c<i>\nОкружение: P&Q\nНачало: 2026-12-05T10:00:00.000Z',
    },
    'critical/long': {
      subject: 'Критический инцидент #12: ' + 'Ж'.repeat(173) + '…',
      text: 'Критический инцидент #12: ' + 'Ж'.repeat(173) + '…\nСервис: ' + S40 + '\nОкружение: Production\nНачало: 2026-12-05T10:00:00.000Z',
      telegram: '<b>Критический инцидент #12: ' + 'Ж'.repeat(173) + '…</b>\nСервис: ' + S40 + '\nОкружение: Production\nНачало: 2026-12-05T10:00:00.000Z',
      pushBody: 'Сервис: ' + S40 + '\nОкружение: Production\nНачало: 2026-12-05T10:00:00.000Z',
    },
    'escalation/full': {
      subject: 'Эскалация #12: API down',
      text: 'Эскалация #12: API down\nСервис: gateway\nОкружение: Production\nНачало: 2026-12-05T10:00:00.000Z',
      telegram: '<b>Эскалация #12: API down</b>\nСервис: gateway\nОкружение: Production\nНачало: 2026-12-05T10:00:00.000Z',
      pushBody: 'Сервис: gateway\nОкружение: Production\nНачало: 2026-12-05T10:00:00.000Z',
    },
    'escalation/sparse': {
      subject: 'Эскалация: API down',
      text: 'Эскалация: API down',
      telegram: '<b>Эскалация: API down</b>',
      pushBody: '',
    },
    'escalation/blank': {
      subject: 'Эскалация #12: без названия',
      text: 'Эскалация #12: без названия\nСервис: gateway\nОкружение: Production\nНачало: 2026-12-05T10:00:00.000Z',
      telegram: '<b>Эскалация #12: без названия</b>\nСервис: gateway\nОкружение: Production\nНачало: 2026-12-05T10:00:00.000Z',
      pushBody: 'Сервис: gateway\nОкружение: Production\nНачало: 2026-12-05T10:00:00.000Z',
    },
    'escalation/hostile': {
      subject: 'Эскалация #7: api Bcc: x@y <b>&"\'',
      text: 'Эскалация #7: api Bcc: x@y <b>&"\'\nСервис: a b c<i>\nОкружение: P&Q\nНачало: 2026-12-05T10:00:00.000Z',
      telegram: '<b>Эскалация #7: api Bcc: x@y &lt;b&gt;&amp;&quot;&#39;</b>\nСервис: a b c&lt;i&gt;\nОкружение: P&amp;Q\nНачало: 2026-12-05T10:00:00.000Z',
      pushBody: 'Сервис: a b c<i>\nОкружение: P&Q\nНачало: 2026-12-05T10:00:00.000Z',
    },
    'escalation/long': {
      subject: 'Эскалация #12: ' + 'Ж'.repeat(184) + '…',
      text: 'Эскалация #12: ' + 'Ж'.repeat(184) + '…\nСервис: ' + S40 + '\nОкружение: Production\nНачало: 2026-12-05T10:00:00.000Z',
      telegram: '<b>Эскалация #12: ' + 'Ж'.repeat(184) + '…</b>\nСервис: ' + S40 + '\nОкружение: Production\nНачало: 2026-12-05T10:00:00.000Z',
      pushBody: 'Сервис: ' + S40 + '\nОкружение: Production\nНачало: 2026-12-05T10:00:00.000Z',
    },
    'recovery/full': {
      subject: 'Восстановлено #12: API down',
      text: 'Восстановлено #12: API down\nСервис: gateway\nОкружение: Production\nНачало: 2026-12-05T10:00:00.000Z',
      telegram: '<b>Восстановлено #12: API down</b>\nСервис: gateway\nОкружение: Production\nНачало: 2026-12-05T10:00:00.000Z',
      pushBody: 'Сервис: gateway\nОкружение: Production\nНачало: 2026-12-05T10:00:00.000Z',
    },
    'recovery/sparse': {
      subject: 'Восстановлено: API down',
      text: 'Восстановлено: API down',
      telegram: '<b>Восстановлено: API down</b>',
      pushBody: '',
    },
    'recovery/blank': {
      subject: 'Восстановлено #12: без названия',
      text: 'Восстановлено #12: без названия\nСервис: gateway\nОкружение: Production\nНачало: 2026-12-05T10:00:00.000Z',
      telegram: '<b>Восстановлено #12: без названия</b>\nСервис: gateway\nОкружение: Production\nНачало: 2026-12-05T10:00:00.000Z',
      pushBody: 'Сервис: gateway\nОкружение: Production\nНачало: 2026-12-05T10:00:00.000Z',
    },
    'recovery/hostile': {
      subject: 'Восстановлено #7: api Bcc: x@y <b>&"\'',
      text: 'Восстановлено #7: api Bcc: x@y <b>&"\'\nСервис: a b c<i>\nОкружение: P&Q\nНачало: 2026-12-05T10:00:00.000Z',
      telegram: '<b>Восстановлено #7: api Bcc: x@y &lt;b&gt;&amp;&quot;&#39;</b>\nСервис: a b c&lt;i&gt;\nОкружение: P&amp;Q\nНачало: 2026-12-05T10:00:00.000Z',
      pushBody: 'Сервис: a b c<i>\nОкружение: P&Q\nНачало: 2026-12-05T10:00:00.000Z',
    },
    'recovery/long': {
      subject: 'Восстановлено #12: ' + 'Ж'.repeat(180) + '…',
      text: 'Восстановлено #12: ' + 'Ж'.repeat(180) + '…\nСервис: ' + S40 + '\nОкружение: Production\nНачало: 2026-12-05T10:00:00.000Z',
      telegram: '<b>Восстановлено #12: ' + 'Ж'.repeat(180) + '…</b>\nСервис: ' + S40 + '\nОкружение: Production\nНачало: 2026-12-05T10:00:00.000Z',
      pushBody: 'Сервис: ' + S40 + '\nОкружение: Production\nНачало: 2026-12-05T10:00:00.000Z',
    },
    'round_invalid/full': {
      subject: 'Проверка не работает: неверные данные раунда #12: API down',
      text: 'Проверка не работает: неверные данные раунда #12: API down\nСервис: gateway\nОкружение: Production\nНачало: 2026-12-05T10:00:00.000Z',
      telegram: '<b>Проверка не работает: неверные данные раунда #12: API down</b>\nСервис: gateway\nОкружение: Production\nНачало: 2026-12-05T10:00:00.000Z',
      pushBody: 'Сервис: gateway\nОкружение: Production\nНачало: 2026-12-05T10:00:00.000Z',
    },
    'round_invalid/sparse': {
      subject: 'Проверка не работает: неверные данные раунда: API down',
      text: 'Проверка не работает: неверные данные раунда: API down',
      telegram: '<b>Проверка не работает: неверные данные раунда: API down</b>',
      pushBody: '',
    },
    'round_invalid/blank': {
      subject: 'Проверка не работает: неверные данные раунда #12: без названия',
      text: 'Проверка не работает: неверные данные раунда #12: без названия\nСервис: gateway\nОкружение: Production\nНачало: 2026-12-05T10:00:00.000Z',
      telegram: '<b>Проверка не работает: неверные данные раунда #12: без названия</b>\nСервис: gateway\nОкружение: Production\nНачало: 2026-12-05T10:00:00.000Z',
      pushBody: 'Сервис: gateway\nОкружение: Production\nНачало: 2026-12-05T10:00:00.000Z',
    },
    'round_invalid/hostile': {
      subject: 'Проверка не работает: неверные данные раунда #7: api Bcc: x@y <b>&"\'',
      text: 'Проверка не работает: неверные данные раунда #7: api Bcc: x@y <b>&"\'\nСервис: a b c<i>\nОкружение: P&Q\nНачало: 2026-12-05T10:00:00.000Z',
      telegram: '<b>Проверка не работает: неверные данные раунда #7: api Bcc: x@y &lt;b&gt;&amp;&quot;&#39;</b>\nСервис: a b c&lt;i&gt;\nОкружение: P&amp;Q\nНачало: 2026-12-05T10:00:00.000Z',
      pushBody: 'Сервис: a b c<i>\nОкружение: P&Q\nНачало: 2026-12-05T10:00:00.000Z',
    },
    'round_invalid/long': {
      subject: 'Проверка не работает: неверные данные раунда #12: ' + 'Ж'.repeat(149) + '…',
      text: 'Проверка не работает: неверные данные раунда #12: ' + 'Ж'.repeat(149) + '…\nСервис: ' + S40 + '\nОкружение: Production\nНачало: 2026-12-05T10:00:00.000Z',
      telegram: '<b>Проверка не работает: неверные данные раунда #12: ' + 'Ж'.repeat(149) + '…</b>\nСервис: ' + S40 + '\nОкружение: Production\nНачало: 2026-12-05T10:00:00.000Z',
      pushBody: 'Сервис: ' + S40 + '\nОкружение: Production\nНачало: 2026-12-05T10:00:00.000Z',
    },
    'escalation_invalid/full': {
      subject: 'Копия политики эскалации инцидента #12 повреждена, таймер эскалации остановлен, займитесь инцидентом вручную: API down',
      text: 'Копия политики эскалации инцидента #12 повреждена, таймер эскалации остановлен, займитесь инцидентом вручную: API down\nСервис: gateway\nОкружение: Production\nНачало: 2026-12-05T10:00:00.000Z',
      telegram: '<b>Копия политики эскалации инцидента #12 повреждена, таймер эскалации остановлен, займитесь инцидентом вручную: API down</b>\nСервис: gateway\nОкружение: Production\nНачало: 2026-12-05T10:00:00.000Z',
      pushBody: 'Сервис: gateway\nОкружение: Production\nНачало: 2026-12-05T10:00:00.000Z',
    },
    'escalation_invalid/sparse': {
      subject: 'Копия политики эскалации инцидента повреждена, таймер эскалации остановлен, займитесь инцидентом вручную: API down',
      text: 'Копия политики эскалации инцидента повреждена, таймер эскалации остановлен, займитесь инцидентом вручную: API down',
      telegram: '<b>Копия политики эскалации инцидента повреждена, таймер эскалации остановлен, займитесь инцидентом вручную: API down</b>',
      pushBody: '',
    },
    'escalation_invalid/blank': {
      subject: 'Копия политики эскалации инцидента #12 повреждена, таймер эскалации остановлен, займитесь инцидентом вручную: без названия',
      text: 'Копия политики эскалации инцидента #12 повреждена, таймер эскалации остановлен, займитесь инцидентом вручную: без названия\nСервис: gateway\nОкружение: Production\nНачало: 2026-12-05T10:00:00.000Z',
      telegram: '<b>Копия политики эскалации инцидента #12 повреждена, таймер эскалации остановлен, займитесь инцидентом вручную: без названия</b>\nСервис: gateway\nОкружение: Production\nНачало: 2026-12-05T10:00:00.000Z',
      pushBody: 'Сервис: gateway\nОкружение: Production\nНачало: 2026-12-05T10:00:00.000Z',
    },
    'escalation_invalid/hostile': {
      subject: 'Копия политики эскалации инцидента #7 повреждена, таймер эскалации остановлен, займитесь инцидентом вручную: api Bcc: x@y <b>&"\'',
      text: 'Копия политики эскалации инцидента #7 повреждена, таймер эскалации остановлен, займитесь инцидентом вручную: api Bcc: x@y <b>&"\'\nСервис: a b c<i>\nОкружение: P&Q\nНачало: 2026-12-05T10:00:00.000Z',
      telegram: '<b>Копия политики эскалации инцидента #7 повреждена, таймер эскалации остановлен, займитесь инцидентом вручную: api Bcc: x@y &lt;b&gt;&amp;&quot;&#39;</b>\nСервис: a b c&lt;i&gt;\nОкружение: P&amp;Q\nНачало: 2026-12-05T10:00:00.000Z',
      pushBody: 'Сервис: a b c<i>\nОкружение: P&Q\nНачало: 2026-12-05T10:00:00.000Z',
    },
    'escalation_invalid/long': {
      subject: 'Копия политики эскалации инцидента #12 повреждена, таймер эскалации остановлен, займитесь инцидентом вручную: ' + 'Ж'.repeat(89) + '…',
      text: 'Копия политики эскалации инцидента #12 повреждена, таймер эскалации остановлен, займитесь инцидентом вручную: ' + 'Ж'.repeat(89) + '…\nСервис: ' + S40 + '\nОкружение: Production\nНачало: 2026-12-05T10:00:00.000Z',
      telegram: '<b>Копия политики эскалации инцидента #12 повреждена, таймер эскалации остановлен, займитесь инцидентом вручную: ' + 'Ж'.repeat(89) + '…</b>\nСервис: ' + S40 + '\nОкружение: Production\nНачало: 2026-12-05T10:00:00.000Z',
      pushBody: 'Сервис: ' + S40 + '\nОкружение: Production\nНачало: 2026-12-05T10:00:00.000Z',
    },
  },
  // T-326 changed the English escalation_invalid wording on purpose (the rows escalation_invalid/* below); everything else is as taken
  en: {
    'warning/full': {
      subject: 'Warning #12: API down',
      text: 'Warning #12: API down\nService: gateway\nEnvironment: Production\nStarted: 2026-12-05T10:00:00.000Z',
      telegram: '<b>Warning #12: API down</b>\nService: gateway\nEnvironment: Production\nStarted: 2026-12-05T10:00:00.000Z',
      pushBody: 'Service: gateway\nEnvironment: Production\nStarted: 2026-12-05T10:00:00.000Z',
    },
    'warning/sparse': {
      subject: 'Warning: API down',
      text: 'Warning: API down',
      telegram: '<b>Warning: API down</b>',
      pushBody: '',
    },
    'warning/blank': {
      subject: 'Warning #12: untitled',
      text: 'Warning #12: untitled\nService: gateway\nEnvironment: Production\nStarted: 2026-12-05T10:00:00.000Z',
      telegram: '<b>Warning #12: untitled</b>\nService: gateway\nEnvironment: Production\nStarted: 2026-12-05T10:00:00.000Z',
      pushBody: 'Service: gateway\nEnvironment: Production\nStarted: 2026-12-05T10:00:00.000Z',
    },
    'warning/hostile': {
      subject: 'Warning #7: api Bcc: x@y <b>&"\'',
      text: 'Warning #7: api Bcc: x@y <b>&"\'\nService: a b c<i>\nEnvironment: P&Q\nStarted: 2026-12-05T10:00:00.000Z',
      telegram: '<b>Warning #7: api Bcc: x@y &lt;b&gt;&amp;&quot;&#39;</b>\nService: a b c&lt;i&gt;\nEnvironment: P&amp;Q\nStarted: 2026-12-05T10:00:00.000Z',
      pushBody: 'Service: a b c<i>\nEnvironment: P&Q\nStarted: 2026-12-05T10:00:00.000Z',
    },
    'warning/long': {
      subject: 'Warning #12: ' + 'Ж'.repeat(186) + '…',
      text: 'Warning #12: ' + 'Ж'.repeat(186) + '…\nService: ' + S40 + '\nEnvironment: Production\nStarted: 2026-12-05T10:00:00.000Z',
      telegram: '<b>Warning #12: ' + 'Ж'.repeat(186) + '…</b>\nService: ' + S40 + '\nEnvironment: Production\nStarted: 2026-12-05T10:00:00.000Z',
      pushBody: 'Service: ' + S40 + '\nEnvironment: Production\nStarted: 2026-12-05T10:00:00.000Z',
    },
    'critical/full': {
      subject: 'Critical incident #12: API down',
      text: 'Critical incident #12: API down\nService: gateway\nEnvironment: Production\nStarted: 2026-12-05T10:00:00.000Z',
      telegram: '<b>Critical incident #12: API down</b>\nService: gateway\nEnvironment: Production\nStarted: 2026-12-05T10:00:00.000Z',
      pushBody: 'Service: gateway\nEnvironment: Production\nStarted: 2026-12-05T10:00:00.000Z',
    },
    'critical/sparse': {
      subject: 'Critical incident: API down',
      text: 'Critical incident: API down',
      telegram: '<b>Critical incident: API down</b>',
      pushBody: '',
    },
    'critical/blank': {
      subject: 'Critical incident #12: untitled',
      text: 'Critical incident #12: untitled\nService: gateway\nEnvironment: Production\nStarted: 2026-12-05T10:00:00.000Z',
      telegram: '<b>Critical incident #12: untitled</b>\nService: gateway\nEnvironment: Production\nStarted: 2026-12-05T10:00:00.000Z',
      pushBody: 'Service: gateway\nEnvironment: Production\nStarted: 2026-12-05T10:00:00.000Z',
    },
    'critical/hostile': {
      subject: 'Critical incident #7: api Bcc: x@y <b>&"\'',
      text: 'Critical incident #7: api Bcc: x@y <b>&"\'\nService: a b c<i>\nEnvironment: P&Q\nStarted: 2026-12-05T10:00:00.000Z',
      telegram: '<b>Critical incident #7: api Bcc: x@y &lt;b&gt;&amp;&quot;&#39;</b>\nService: a b c&lt;i&gt;\nEnvironment: P&amp;Q\nStarted: 2026-12-05T10:00:00.000Z',
      pushBody: 'Service: a b c<i>\nEnvironment: P&Q\nStarted: 2026-12-05T10:00:00.000Z',
    },
    'critical/long': {
      subject: 'Critical incident #12: ' + 'Ж'.repeat(176) + '…',
      text: 'Critical incident #12: ' + 'Ж'.repeat(176) + '…\nService: ' + S40 + '\nEnvironment: Production\nStarted: 2026-12-05T10:00:00.000Z',
      telegram: '<b>Critical incident #12: ' + 'Ж'.repeat(176) + '…</b>\nService: ' + S40 + '\nEnvironment: Production\nStarted: 2026-12-05T10:00:00.000Z',
      pushBody: 'Service: ' + S40 + '\nEnvironment: Production\nStarted: 2026-12-05T10:00:00.000Z',
    },
    'escalation/full': {
      subject: 'Escalation #12: API down',
      text: 'Escalation #12: API down\nService: gateway\nEnvironment: Production\nStarted: 2026-12-05T10:00:00.000Z',
      telegram: '<b>Escalation #12: API down</b>\nService: gateway\nEnvironment: Production\nStarted: 2026-12-05T10:00:00.000Z',
      pushBody: 'Service: gateway\nEnvironment: Production\nStarted: 2026-12-05T10:00:00.000Z',
    },
    'escalation/sparse': {
      subject: 'Escalation: API down',
      text: 'Escalation: API down',
      telegram: '<b>Escalation: API down</b>',
      pushBody: '',
    },
    'escalation/blank': {
      subject: 'Escalation #12: untitled',
      text: 'Escalation #12: untitled\nService: gateway\nEnvironment: Production\nStarted: 2026-12-05T10:00:00.000Z',
      telegram: '<b>Escalation #12: untitled</b>\nService: gateway\nEnvironment: Production\nStarted: 2026-12-05T10:00:00.000Z',
      pushBody: 'Service: gateway\nEnvironment: Production\nStarted: 2026-12-05T10:00:00.000Z',
    },
    'escalation/hostile': {
      subject: 'Escalation #7: api Bcc: x@y <b>&"\'',
      text: 'Escalation #7: api Bcc: x@y <b>&"\'\nService: a b c<i>\nEnvironment: P&Q\nStarted: 2026-12-05T10:00:00.000Z',
      telegram: '<b>Escalation #7: api Bcc: x@y &lt;b&gt;&amp;&quot;&#39;</b>\nService: a b c&lt;i&gt;\nEnvironment: P&amp;Q\nStarted: 2026-12-05T10:00:00.000Z',
      pushBody: 'Service: a b c<i>\nEnvironment: P&Q\nStarted: 2026-12-05T10:00:00.000Z',
    },
    'escalation/long': {
      subject: 'Escalation #12: ' + 'Ж'.repeat(183) + '…',
      text: 'Escalation #12: ' + 'Ж'.repeat(183) + '…\nService: ' + S40 + '\nEnvironment: Production\nStarted: 2026-12-05T10:00:00.000Z',
      telegram: '<b>Escalation #12: ' + 'Ж'.repeat(183) + '…</b>\nService: ' + S40 + '\nEnvironment: Production\nStarted: 2026-12-05T10:00:00.000Z',
      pushBody: 'Service: ' + S40 + '\nEnvironment: Production\nStarted: 2026-12-05T10:00:00.000Z',
    },
    'recovery/full': {
      subject: 'Recovered #12: API down',
      text: 'Recovered #12: API down\nService: gateway\nEnvironment: Production\nStarted: 2026-12-05T10:00:00.000Z',
      telegram: '<b>Recovered #12: API down</b>\nService: gateway\nEnvironment: Production\nStarted: 2026-12-05T10:00:00.000Z',
      pushBody: 'Service: gateway\nEnvironment: Production\nStarted: 2026-12-05T10:00:00.000Z',
    },
    'recovery/sparse': {
      subject: 'Recovered: API down',
      text: 'Recovered: API down',
      telegram: '<b>Recovered: API down</b>',
      pushBody: '',
    },
    'recovery/blank': {
      subject: 'Recovered #12: untitled',
      text: 'Recovered #12: untitled\nService: gateway\nEnvironment: Production\nStarted: 2026-12-05T10:00:00.000Z',
      telegram: '<b>Recovered #12: untitled</b>\nService: gateway\nEnvironment: Production\nStarted: 2026-12-05T10:00:00.000Z',
      pushBody: 'Service: gateway\nEnvironment: Production\nStarted: 2026-12-05T10:00:00.000Z',
    },
    'recovery/hostile': {
      subject: 'Recovered #7: api Bcc: x@y <b>&"\'',
      text: 'Recovered #7: api Bcc: x@y <b>&"\'\nService: a b c<i>\nEnvironment: P&Q\nStarted: 2026-12-05T10:00:00.000Z',
      telegram: '<b>Recovered #7: api Bcc: x@y &lt;b&gt;&amp;&quot;&#39;</b>\nService: a b c&lt;i&gt;\nEnvironment: P&amp;Q\nStarted: 2026-12-05T10:00:00.000Z',
      pushBody: 'Service: a b c<i>\nEnvironment: P&Q\nStarted: 2026-12-05T10:00:00.000Z',
    },
    'recovery/long': {
      subject: 'Recovered #12: ' + 'Ж'.repeat(184) + '…',
      text: 'Recovered #12: ' + 'Ж'.repeat(184) + '…\nService: ' + S40 + '\nEnvironment: Production\nStarted: 2026-12-05T10:00:00.000Z',
      telegram: '<b>Recovered #12: ' + 'Ж'.repeat(184) + '…</b>\nService: ' + S40 + '\nEnvironment: Production\nStarted: 2026-12-05T10:00:00.000Z',
      pushBody: 'Service: ' + S40 + '\nEnvironment: Production\nStarted: 2026-12-05T10:00:00.000Z',
    },
    'round_invalid/full': {
      subject: 'Check is not working: invalid round data #12: API down',
      text: 'Check is not working: invalid round data #12: API down\nService: gateway\nEnvironment: Production\nStarted: 2026-12-05T10:00:00.000Z',
      telegram: '<b>Check is not working: invalid round data #12: API down</b>\nService: gateway\nEnvironment: Production\nStarted: 2026-12-05T10:00:00.000Z',
      pushBody: 'Service: gateway\nEnvironment: Production\nStarted: 2026-12-05T10:00:00.000Z',
    },
    'round_invalid/sparse': {
      subject: 'Check is not working: invalid round data: API down',
      text: 'Check is not working: invalid round data: API down',
      telegram: '<b>Check is not working: invalid round data: API down</b>',
      pushBody: '',
    },
    'round_invalid/blank': {
      subject: 'Check is not working: invalid round data #12: untitled',
      text: 'Check is not working: invalid round data #12: untitled\nService: gateway\nEnvironment: Production\nStarted: 2026-12-05T10:00:00.000Z',
      telegram: '<b>Check is not working: invalid round data #12: untitled</b>\nService: gateway\nEnvironment: Production\nStarted: 2026-12-05T10:00:00.000Z',
      pushBody: 'Service: gateway\nEnvironment: Production\nStarted: 2026-12-05T10:00:00.000Z',
    },
    'round_invalid/hostile': {
      subject: 'Check is not working: invalid round data #7: api Bcc: x@y <b>&"\'',
      text: 'Check is not working: invalid round data #7: api Bcc: x@y <b>&"\'\nService: a b c<i>\nEnvironment: P&Q\nStarted: 2026-12-05T10:00:00.000Z',
      telegram: '<b>Check is not working: invalid round data #7: api Bcc: x@y &lt;b&gt;&amp;&quot;&#39;</b>\nService: a b c&lt;i&gt;\nEnvironment: P&amp;Q\nStarted: 2026-12-05T10:00:00.000Z',
      pushBody: 'Service: a b c<i>\nEnvironment: P&Q\nStarted: 2026-12-05T10:00:00.000Z',
    },
    'round_invalid/long': {
      subject: 'Check is not working: invalid round data #12: ' + 'Ж'.repeat(153) + '…',
      text: 'Check is not working: invalid round data #12: ' + 'Ж'.repeat(153) + '…\nService: ' + S40 + '\nEnvironment: Production\nStarted: 2026-12-05T10:00:00.000Z',
      telegram: '<b>Check is not working: invalid round data #12: ' + 'Ж'.repeat(153) + '…</b>\nService: ' + S40 + '\nEnvironment: Production\nStarted: 2026-12-05T10:00:00.000Z',
      pushBody: 'Service: ' + S40 + '\nEnvironment: Production\nStarted: 2026-12-05T10:00:00.000Z',
    },
    'escalation_invalid/full': {
      subject: 'The escalation policy copy of incident #12 is corrupted, the escalation timer has stopped, handle the incident manually: API down',
      text: 'The escalation policy copy of incident #12 is corrupted, the escalation timer has stopped, handle the incident manually: API down\nService: gateway\nEnvironment: Production\nStarted: 2026-12-05T10:00:00.000Z',
      telegram: '<b>The escalation policy copy of incident #12 is corrupted, the escalation timer has stopped, handle the incident manually: API down</b>\nService: gateway\nEnvironment: Production\nStarted: 2026-12-05T10:00:00.000Z',
      pushBody: 'Service: gateway\nEnvironment: Production\nStarted: 2026-12-05T10:00:00.000Z',
    },
    'escalation_invalid/sparse': {
      subject: 'The escalation policy copy of incident is corrupted, the escalation timer has stopped, handle the incident manually: API down',
      text: 'The escalation policy copy of incident is corrupted, the escalation timer has stopped, handle the incident manually: API down',
      telegram: '<b>The escalation policy copy of incident is corrupted, the escalation timer has stopped, handle the incident manually: API down</b>',
      pushBody: '',
    },
    'escalation_invalid/blank': {
      subject: 'The escalation policy copy of incident #12 is corrupted, the escalation timer has stopped, handle the incident manually: untitled',
      text: 'The escalation policy copy of incident #12 is corrupted, the escalation timer has stopped, handle the incident manually: untitled\nService: gateway\nEnvironment: Production\nStarted: 2026-12-05T10:00:00.000Z',
      telegram: '<b>The escalation policy copy of incident #12 is corrupted, the escalation timer has stopped, handle the incident manually: untitled</b>\nService: gateway\nEnvironment: Production\nStarted: 2026-12-05T10:00:00.000Z',
      pushBody: 'Service: gateway\nEnvironment: Production\nStarted: 2026-12-05T10:00:00.000Z',
    },
    'escalation_invalid/hostile': {
      subject: 'The escalation policy copy of incident #7 is corrupted, the escalation timer has stopped, handle the incident manually: api Bcc: x@y <b>&"\'',
      text: 'The escalation policy copy of incident #7 is corrupted, the escalation timer has stopped, handle the incident manually: api Bcc: x@y <b>&"\'\nService: a b c<i>\nEnvironment: P&Q\nStarted: 2026-12-05T10:00:00.000Z',
      telegram: '<b>The escalation policy copy of incident #7 is corrupted, the escalation timer has stopped, handle the incident manually: api Bcc: x@y &lt;b&gt;&amp;&quot;&#39;</b>\nService: a b c&lt;i&gt;\nEnvironment: P&amp;Q\nStarted: 2026-12-05T10:00:00.000Z',
      pushBody: 'Service: a b c<i>\nEnvironment: P&Q\nStarted: 2026-12-05T10:00:00.000Z',
    },
    'escalation_invalid/long': {
      subject: 'The escalation policy copy of incident #12 is corrupted, the escalation timer has stopped, handle the incident manually: ' + 'Ж'.repeat(78) + '…',
      text: 'The escalation policy copy of incident #12 is corrupted, the escalation timer has stopped, handle the incident manually: ' + 'Ж'.repeat(78) + '…\nService: ' + S40 + '\nEnvironment: Production\nStarted: 2026-12-05T10:00:00.000Z',
      telegram: '<b>The escalation policy copy of incident #12 is corrupted, the escalation timer has stopped, handle the incident manually: ' + 'Ж'.repeat(78) + '…</b>\nService: ' + S40 + '\nEnvironment: Production\nStarted: 2026-12-05T10:00:00.000Z',
      pushBody: 'Service: ' + S40 + '\nEnvironment: Production\nStarted: 2026-12-05T10:00:00.000Z',
    },
  },
};

describe('built-in output is unchanged by the move to core (T-334 snapshot)', () => {
  const VARIANTS: Readonly<Record<string, Partial<MessageFacts>>> = {
    full: {},
    sparse: { incidentNumber: null, serviceName: null, envName: null, startedAtMs: null },
    blank: { title: ' \u0000\r\n' },
    hostile: { title: 'api\r\nBcc: x@y <b>&"\'', serviceName: 'a\u0000b\u202ec<i>', envName: 'P&Q', incidentNumber: 7 },
    long: { title: 'Ж'.repeat(250), serviceName: 's'.repeat(40) },
  };
  const outputs = (locale: 'ru' | 'en'): Record<string, unknown> => {
    const out: Record<string, unknown> = {};
    for (const event of MESSAGE_EVENTS) {
      for (const [variant, over] of Object.entries(VARIANTS)) {
        const f = facts({ event, locale, ...over });
        const subject = subjectOf(f);
        const text = builtInText(f);
        const push = pushTexts(f, null);
        expect(emailTexts(f, null)).toEqual({ subject, text, problems: [] });
        expect(push.title).toBe(subject);
        out[`${event}/${variant}`] = { subject, text, telegram: builtInHtml(f), pushBody: push.body };
      }
    }
    return out;
  };

  it.each(['ru', 'en'] as const)('%s: every event and variant gives the recorded output', (locale) => {
    expect(outputs(locale)).toEqual(EXPECTED_BUILT_IN[locale]);
  });

  it('a missing or unknown locale gives exactly the Russian output', () => {
    const ru = outputs('ru');
    for (const locale of [undefined, null, 'de', 'EN']) {
      for (const event of MESSAGE_EVENTS) {
        const f = facts({ event, locale });
        expect({ subject: subjectOf(f), text: builtInText(f), telegram: builtInHtml(f), pushBody: pushTexts(f, null).body }).toEqual(ru[`${event}/full`]);
      }
    }
  });

  it('an unrenderable template falls back to exactly the built-in output in every channel', () => {
    for (const locale of ['ru', 'en'] as const) {
      const f = facts({ locale });
      const email = emailTexts(f, '{{tenant.secret_variable}}');
      expect([email.subject, email.text]).toEqual([subjectOf(f), builtInText(f)]);
      expect(pushTexts(f, '{{tenant.secret_variable}}').body).toBe(pushTexts(f, null).body);
    }
  });

  it('the texts are those of core: the same events, the same functions (one source, T-334)', () => {
    expect([...BUILT_IN_EVENTS]).toEqual([...MESSAGE_EVENTS]);
    for (const locale of ['ru', 'en'] as const) {
      for (const event of MESSAGE_EVENTS) {
        const f = facts({ event, locale });
        expect(subjectOf(f)).toBe(builtInSubject(f));
        expect(builtInText(f)).toBe(coreBuiltInText(f));
      }
      expect(fallbackTitleOf(locale)).toBe(BUILT_IN_WORDS[locale].fallbackTitle);
    }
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

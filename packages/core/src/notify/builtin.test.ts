import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import {
  BUILT_IN_EVENTS, BUILT_IN_WORDS, DEFAULT_TEMPLATE_CHANNELS, MAX_SUBJECT_LENGTH, MAX_TEMPLATE_SOURCE_LENGTH, TEXT_LOCALES, builtInSubject,
  builtInText, defaultTemplate, escapeHtml, fallbackTitleOf, renderTemplate, textLocaleOf, validateTemplate,
} from './index.ts';
import type { BuiltInFacts, RenderResult, TemplateContext } from './index.ts';

const facts = (over: Partial<BuiltInFacts> = {}): BuiltInFacts => ({
  event: 'critical',
  incidentNumber: 12,
  title: 'API down',
  envName: 'Production',
  serviceName: 'gateway',
  startedAtMs: Date.UTC(2026, 11, 5, 10, 0),
  ...over,
});

const contextOf = (f: BuiltInFacts): TemplateContext => ({
  'env.name': f.envName,
  'service.name': f.serviceName,
  'check.title': f.title,
  'incident.id': f.incidentNumber,
  'incident.started_at': f.startedAtMs,
});

const text = (r: RenderResult): string => (r.ok ? r.text : assert.fail(JSON.stringify(r.errors)));
const render = (source: string, f: BuiltInFacts, channel: 'telegram' | 'email' | 'push'): string =>
  text(renderTemplate(source, contextOf(f), { channel, timeZone: 'Europe/Berlin', limit: 4096, maxValueLength: 1000 }));
const source = (event: string, channel: string, locale: unknown): string => defaultTemplate(event, channel, locale) ?? assert.fail(`no default for ${event}/${channel}`);

// The template events of the API contract (NOTIFICATION_EVENTS without digest) and its body limit (MAX_TEMPLATE_LENGTH, contracts).
const TEMPLATE_EVENTS = ['warning', 'critical', 'escalation', 'recovery'] as const;
const CONTRACT_MAX_TEMPLATE_LENGTH = 4000;
const CYRILLIC = /[А-Яа-яЁё]/u;

describe('built-in texts', () => {
  it('textLocaleOf accepts only the exact en', () => {
    assert.equal(textLocaleOf('en'), 'en');
    for (const value of ['ru', 'EN', 'en ', 'en-US', '', undefined, null, 5, {}, ['en']]) assert.equal(textLocaleOf(value), 'ru');
  });

  it('exact subjects and texts in both languages', () => {
    assert.equal(builtInSubject(facts()), 'Критический инцидент #12: API down');
    assert.equal(builtInSubject(facts({ locale: 'en' })), 'Critical incident #12: API down');
    assert.equal(
      builtInText(facts({ locale: 'en' })),
      'Critical incident #12: API down\nService: gateway\nEnvironment: Production\nStarted: 2026-12-05T10:00:00.000Z',
    );
    assert.equal(builtInText(facts({ event: 'recovery', incidentNumber: null, serviceName: null, envName: null, startedAtMs: null })), 'Восстановлено: API down');
    assert.equal(
      builtInSubject(facts({ event: 'escalation_invalid', incidentNumber: 7, title: 'gateway' })),
      'Копия политики эскалации инцидента #7 повреждена, таймер эскалации остановлен, займитесь инцидентом вручную: gateway',
    );
  });

  // T-326: the English page of a broken policy copy reads as a sentence, like the Russian one
  it('exact English subject of a broken policy copy, with and without the number', () => {
    assert.equal(
      builtInSubject(facts({ event: 'escalation_invalid', incidentNumber: 7, title: 'gateway', locale: 'en' })),
      'The escalation policy copy of incident #7 is corrupted, the escalation timer has stopped, handle the incident manually: gateway',
    );
    assert.equal(
      builtInSubject(facts({ event: 'escalation_invalid', incidentNumber: null, title: 'gateway', locale: 'en' })),
      'The escalation policy copy of incident is corrupted, the escalation timer has stopped, handle the incident manually: gateway',
    );
  });

  it('a blank title gets the fallback title of the locale; the subject is one safe line, never longer than the limit', () => {
    assert.equal(builtInSubject(facts({ title: ' \u0000\r\n' })), `Критический инцидент #12: ${fallbackTitleOf('ru')}`);
    assert.equal(builtInSubject(facts({ title: '‮', locale: 'en' })), 'Critical incident #12: untitled');
    const long = builtInSubject(facts({ title: `a\r\nBcc: x@y ${'z'.repeat(500)}` }));
    assert.doesNotMatch(long, /[\r\n]/);
    assert.equal([...long].length, MAX_SUBJECT_LENGTH);
  });

  it('control, surrogate and bidi characters of a value never reach a line', () => {
    const t = builtInText(facts({ serviceName: 'a\u0000b‮c\ud800', envName: 'x\ny' }));
    assert.doesNotMatch(t, /[\u0000‮\ud800]/u);
    assert.equal(t.split('\n').length, 4);
  });

  it('every event has its own head in both languages; English has no Cyrillic, Russian is Russian', () => {
    for (const locale of TEXT_LOCALES) {
      const heads = BUILT_IN_EVENTS.map((event) => builtInSubject(facts({ event, locale })));
      assert.equal(new Set(heads).size, BUILT_IN_EVENTS.length);
      for (const head of heads) assert.equal(CYRILLIC.test(head), locale === 'ru');
    }
  });

  it('the words cannot be changed at run time', () => {
    assert.ok(Object.isFrozen(BUILT_IN_WORDS) && Object.isFrozen(BUILT_IN_WORDS.ru) && Object.isFrozen(BUILT_IN_WORDS.en.head) && Object.isFrozen(BUILT_IN_WORDS.ru.tail));
    assert.throws(() => {
      (BUILT_IN_WORDS.ru.head as Record<string, string>)['critical'] = 'x';
    }, TypeError);
  });
});

describe('default templates (N5 editor)', () => {
  it('exist for every template event, template channel and locale; can be saved and rendered unchanged', () => {
    for (const event of BUILT_IN_EVENTS) {
      for (const channel of DEFAULT_TEMPLATE_CHANNELS) {
        for (const locale of TEXT_LOCALES) {
          const body = source(event, channel, locale);
          assert.deepEqual(validateTemplate(body, { channel }), [], `${event}/${channel}/${locale}`);
          assert.ok(body.length <= CONTRACT_MAX_TEMPLATE_LENGTH && body.length <= MAX_TEMPLATE_SOURCE_LENGTH);
          assert.equal(CYRILLIC.test(body), locale === 'ru', `${event}/${channel}/${locale}`);
          const r = renderTemplate(body, contextOf(facts({ event })), { channel, timeZone: 'UTC', limit: 4096, maxValueLength: 1000 });
          assert.ok(r.ok && r.problems.length === 0, `${event}/${channel}/${locale}`);
        }
      }
    }
  });

  it('exact sources of one event in every channel', () => {
    assert.equal(
      source('critical', 'telegram', 'ru'),
      '<b>Критический инцидент{{#incident.id}} #{{incident.id}}{{/incident.id}}: {{check.title}}</b>' +
        '{{#service.name}}\nСервис: {{service.name}}{{/service.name}}' +
        '{{#env.name}}\nОкружение: {{env.name}}{{/env.name}}' +
        '{{#incident.started_at}}\nНачало: {{incident.started_at | datetime}}{{/incident.started_at}}',
    );
    assert.equal(
      source('recovery', 'email', 'en'),
      '<p><b>Recovered{{#incident.id}} #{{incident.id}}{{/incident.id}}: {{check.title}}</b></p>' +
        '{{#service.name}}\n<p>Service: {{service.name}}</p>{{/service.name}}' +
        '{{#env.name}}\n<p>Environment: {{env.name}}</p>{{/env.name}}' +
        '{{#incident.started_at}}\n<p>Started: {{incident.started_at | datetime}}</p>{{/incident.started_at}}',
    );
    assert.equal(
      source('warning', 'push', 'ru'),
      '{{#service.name}}Сервис: {{service.name}}\n{{/service.name}}' +
        '{{#env.name}}Окружение: {{env.name}}\n{{/env.name}}' +
        '{{#incident.started_at}}Начало: {{incident.started_at | datetime}}{{/incident.started_at}}',
    );
  });

  it('render the built-in lines, the start in the zone of the company (the only difference besides a blank title)', () => {
    for (const locale of TEXT_LOCALES) {
      for (const event of TEMPLATE_EVENTS) {
        const f = facts({ event, locale });
        const lines = builtInText(f).split('\n');
        const zoned = [...lines.slice(0, 3), lines[3]?.replace('2026-12-05T10:00:00.000Z', '2026-12-05 11:00')];
        assert.equal(render(source(event, 'telegram', locale), f, 'telegram'), [`<b>${escapeHtml(zoned[0] ?? '')}</b>`, ...zoned.slice(1).map((l) => escapeHtml(l ?? ''))].join('\n'));
        assert.equal(render(source(event, 'email', locale), f, 'email'), [`<p><b>${zoned[0] ?? ''}</b></p>`, ...zoned.slice(1).map((l) => `<p>${l ?? ''}</p>`)].join('\n'));
        assert.equal(render(source(event, 'push', locale), f, 'push'), zoned.slice(1).join('\n'));
      }
    }
  });

  it('a missing fact leaves out its line, as in the built-in text; a missing number leaves out " #N"', () => {
    const f = facts({ incidentNumber: null, serviceName: null, startedAtMs: null });
    assert.equal(render(source('critical', 'telegram', 'ru'), f, 'telegram'), '<b>Критический инцидент: API down</b>\nОкружение: Production');
    assert.equal(builtInText(f), 'Критический инцидент: API down\nОкружение: Production');
    assert.equal(render(source('critical', 'push', 'en'), f, 'push'), 'Environment: Production\n');
  });

  it('values are escaped exactly as in the built-in Telegram text', () => {
    const f = facts({ title: '<b>&"\'', serviceName: 'P&Q<i>', startedAtMs: null });
    const [head = '', ...rest] = builtInText(f).split('\n');
    assert.equal(render(source('critical', 'telegram', 'ru'), f, 'telegram'), [`<b>${escapeHtml(head)}</b>`, ...rest.map(escapeHtml)].join('\n'));
    assert.equal(render(source('critical', 'push', 'ru'), f, 'push'), 'Сервис: P&Q<i>\nОкружение: Production\n');
  });

  it('no default for a webhook, a digest, an unknown event or channel; an unknown locale is Russian', () => {
    for (const locale of TEXT_LOCALES) {
      assert.equal(defaultTemplate('critical', 'webhook', locale), null);
      assert.equal(defaultTemplate('digest', 'email', locale), null);
    }
    for (const [event, channel] of [['', 'email'], ['critical', ''], ['__proto__', 'email'], ['critical', 'constructor'], ['CRITICAL', 'email'], ['critical', 'Email']]) {
      assert.equal(defaultTemplate(event ?? '', channel ?? '', 'ru'), null);
    }
    for (const locale of [undefined, null, '', 'EN', 'de', 5]) assert.equal(defaultTemplate('critical', 'email', locale), defaultTemplate('critical', 'email', 'ru'));
    assert.notEqual(defaultTemplate('critical', 'email', 'en'), defaultTemplate('critical', 'email', 'ru'));
  });

  it('telegram and email have their own default per event and locale; push (the body below the title) only per locale', () => {
    const headed = BUILT_IN_EVENTS.flatMap((e) => (['telegram', 'email'] as const).flatMap((c) => TEXT_LOCALES.map((l) => source(e, c, l))));
    assert.equal(new Set(headed).size, headed.length);
    for (const locale of TEXT_LOCALES) assert.equal(new Set(BUILT_IN_EVENTS.map((e) => source(e, 'push', locale))).size, 1);
    assert.notEqual(source('critical', 'push', 'ru'), source('critical', 'push', 'en'));
  });
});

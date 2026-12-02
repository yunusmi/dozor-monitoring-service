import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { setErrorSink } from '../report';
import { useFormat, useI18n } from './context';
import { createFormatters, isValidTimeZone, resolveTimeZone } from './format';
import { I18nProvider, LOCALE_STORAGE_KEY } from './I18nProvider';
import { MissingTranslationError, defineMessages, translate, validateBundle, type MessageBundle } from './messages';

afterEach(cleanup);
beforeEach(() => { localStorage.clear(); });

const messages = defineMessages('demo', {
  ru: {
    hello: 'Привет, {name}',
    open: { one: '{count} открытый', few: '{count} открытых', many: '{count} открытых', other: '{count} открытых' },
    plain: 'Текст',
  },
  en: {
    hello: 'Hello, {name}',
    open: { one: '{count} open', other: '{count} open' },
    plain: 'Text',
  },
});

describe('translate', () => {
  it('interpolates parameters', () => {
    expect(translate(messages, 'ru', 'hello', { name: 'Аня' })).toBe('Привет, Аня');
    expect(translate(messages, 'en', 'hello', { name: 'Anna' })).toBe('Hello, Anna');
  });

  it('picks Russian plural forms by CLDR rules (1, 2-4, 5-20, 21, 22, 25, 0, 11, 111, 1.5)', () => {
    const t = (n: number) => translate(messages, 'ru', 'open', { count: n });
    expect(t(1)).toBe('1 открытый');
    expect(t(2)).toBe('2 открытых');
    expect(t(5)).toBe('5 открытых');
    expect(t(21)).toBe('21 открытый');
    expect(t(22)).toBe('22 открытых');
    expect(t(11)).toBe('11 открытых');
    expect(t(0)).toBe('0 открытых');
    expect(t(111)).toBe('111 открытых');
    expect(t(1.5)).toBe('1,5 открытых');
    expect(t(1000)).toContain('открытых');
  });

  it('English has one and other', () => {
    expect(translate(messages, 'en', 'open', { count: 1 })).toBe('1 open');
    expect(translate(messages, 'en', 'open', { count: 2 })).toBe('2 open');
  });

  it('formats numbers with the language of the user', () => {
    expect(translate(messages, 'en', 'open', { count: 1234 })).toBe('1,234 open');
  });

  it('a plural message without a finite count, or a message without its parameter, throws instead of printing garbage', () => {
    expect(() => translate(messages, 'ru', 'open')).toThrow(TypeError);
    expect(() => translate(messages, 'ru', 'open', { count: Number.NaN })).toThrow(TypeError);
    expect(() => translate(messages, 'ru', 'hello')).toThrow(TypeError);
  });

  it('an unknown key throws MissingTranslationError with the namespace and the language', () => {
    expect(() => translate(messages, 'en', 'nope')).toThrowError(MissingTranslationError);
    try {
      translate(messages, 'en', 'nope');
    } catch (e) {
      expect(e).toMatchObject({ ns: 'demo', key: 'nope', locale: 'en' });
    }
  });

  it('does not run code or HTML from a parameter (it stays text)', () => {
    expect(translate(messages, 'en', 'hello', { name: '<img src=x onerror=alert(1)>' })).toBe('Hello, <img src=x onerror=alert(1)>');
  });
});

describe('validateBundle', () => {
  const bundle = (ru: MessageBundle['ru'], en: MessageBundle['en'], ns = 'demo'): MessageBundle => ({ ns, ru, en });

  it('accepts a complete bundle', () => {
    expect(validateBundle(messages)).toEqual([]);
  });

  it('reports a key that exists in one language only, both ways', () => {
    const problems = validateBundle(bundle({ a: 'а', b: 'б' }, { a: 'a', c: 'c' }));
    expect(problems).toContain('"b" has no en translation');
    expect(problems).toContain('"c" has no ru translation');
  });

  it('reports empty text, wrong plural forms, missing {count}, and differing placeholders', () => {
    const problems = validateBundle(
      bundle(
        { empty: ' ', p: { one: '{count}', other: '{count}' }, q: { one: 'x', few: 'x', many: 'x', other: 'x' }, h: 'Привет {name}' },
        { empty: 'x', p: { one: '{count}', other: '{count}' }, q: { one: 'x', other: 'x' }, h: 'Hello {user}' },
      ),
    );
    expect(problems.join('\n')).toContain('ru:empty: empty text');
    expect(problems.join('\n')).toContain('ru:p: plural form "few" is required');
    expect(problems.join('\n')).toContain('ru:p: plural form "many" is required');
    expect(problems.join('\n')).toContain('ru:q: a plural message must use {count}');
    expect(problems.join('\n')).toContain('"h": placeholders differ');
  });

  it('rejects an unknown plural form and a bad namespace', () => {
    const problems = validateBundle(bundle({ a: { other: '{count}', several: 'x' } as never }, { a: { one: '{count}', other: '{count}', several: 'x' } as never }, 'Bad_NS'));
    expect(problems.join('\n')).toContain('unknown plural form "several"');
    expect(problems.join('\n')).toContain('must be kebab-case');
  });
});

function Probe() {
  const t = messages.useT();
  const { locale, setLocale } = useI18n();
  return (
    <>
      <p data-testid="hello">{t('hello', { name: 'Аня' })}</p>
      <p data-testid="locale">{locale}</p>
      <button onClick={() => { setLocale('en'); }}>en</button>
      <p data-testid="missing">{(() => { try { return (t as (k: string) => string)('nope'); } catch (e) { return `THROWN:${(e as Error).name}`; } })()}</p>
    </>
  );
}

function renderProbe(props: Partial<Parameters<typeof I18nProvider>[0]> = {}) {
  return render(
    <I18nProvider timeZonePolicy="profile-first" strict {...props}><Probe /></I18nProvider>,
  );
}

describe('I18nProvider', () => {
  it('defaults to Russian and sets <html lang>', () => {
    renderProbe();
    expect(screen.getByTestId('locale').textContent).toBe('ru');
    expect(screen.getByTestId('hello').textContent).toBe('Привет, Аня');
    expect(document.documentElement.lang).toBe('ru');
  });

  it('uses the profile language when nothing is stored, and a stored choice beats the profile', () => {
    renderProbe({ profileLocale: 'en' });
    expect(screen.getByTestId('locale').textContent).toBe('en');
    cleanup();
    localStorage.setItem(LOCALE_STORAGE_KEY, 'ru');
    renderProbe({ profileLocale: 'en' });
    expect(screen.getByTestId('locale').textContent).toBe('ru');
  });

  it('ignores an unknown profile or stored language', () => {
    localStorage.setItem(LOCALE_STORAGE_KEY, 'de');
    renderProbe({ profileLocale: 'fr' });
    expect(screen.getByTestId('locale').textContent).toBe('ru');
  });

  it('switching the language re-renders, stores the choice and updates <html lang>', () => {
    renderProbe();
    fireEvent.click(screen.getByText('en'));
    expect(screen.getByTestId('hello').textContent).toBe('Hello, Аня');
    expect(localStorage.getItem(LOCALE_STORAGE_KEY)).toBe('en');
    expect(document.documentElement.lang).toBe('en');
  });

  it('in strict mode (dev and tests) a missing key throws, so it cannot pass unnoticed', () => {
    renderProbe();
    expect(screen.getByTestId('missing').textContent).toBe('THROWN:MissingTranslationError');
  });

  it('in production mode the key itself is shown (visible, not blank) and the problem is reported once', () => {
    const reported: unknown[] = [];
    const previous = setErrorSink((e) => reported.push(e));
    renderProbe({ strict: false });
    expect(screen.getByTestId('missing').textContent).toBe('demo.nope');
    expect(reported).toHaveLength(1);
    expect(reported[0]).toBeInstanceOf(MissingTranslationError);
    setErrorSink(previous);
  });

  it('survives blocked localStorage', () => {
    const spy = vi.spyOn(Storage.prototype, 'setItem').mockImplementation(() => { throw new Error('blocked'); });
    try {
      renderProbe();
      fireEvent.click(screen.getByText('en'));
      expect(screen.getByTestId('locale').textContent).toBe('en');
    } finally {
      spy.mockRestore();
    }
  });
});

describe('dates, numbers and time zones through Intl', () => {
  const instant = '2026-12-01T21:30:00Z';

  it('the same instant shows the wall clock of the chosen zone, in the chosen language', () => {
    const moscow = createFormatters('ru', 'Europe/Moscow');
    const berlin = createFormatters('en', 'Europe/Berlin');
    expect(moscow.time(instant)).toBe('00:30');
    expect(berlin.time(instant)).toBe('22:30');
    expect(moscow.date(instant)).toBe('2 дек. 2026 г.');
    expect(berlin.date(instant)).toBe('Dec 1, 2026');
  });

  it('a date near midnight lands on the next day in an eastern zone (the zone matters, not the browser)', () => {
    expect(createFormatters('en', 'Asia/Tokyo').date(instant)).toBe('Dec 2, 2026');
    expect(createFormatters('en', 'America/Los_Angeles').date(instant)).toBe('Dec 1, 2026');
  });

  it('formats numbers by language and relative times with numeric:auto', () => {
    expect(createFormatters('ru', 'UTC').number(1234.5)).toBe('1 234,5');
    expect(createFormatters('en', 'UTC').number(1234.5)).toBe('1,234.5');
    const now = new Date('2026-12-01T12:00:00Z');
    expect(createFormatters('en', 'UTC').relative('2026-12-01T11:57:00Z', now)).toBe('3 minutes ago');
    expect(createFormatters('en', 'UTC').relative('2026-12-02T12:00:00Z', now)).toBe('tomorrow');
    expect(createFormatters('ru', 'UTC').relative('2026-12-01T11:57:00Z', now)).toBe('3 минуты назад');
  });

  it('an invalid date throws (never prints "Invalid Date")', () => {
    expect(() => createFormatters('en', 'UTC').date('not a date')).toThrow(RangeError);
  });

  it('resolveTimeZone: policy decides, an invalid zone is skipped, nothing valid falls back to the browser', () => {
    expect(resolveTimeZone('profile-first', 'Asia/Tokyo', 'Europe/Moscow')).toBe('Asia/Tokyo');
    expect(resolveTimeZone('company-first', 'Asia/Tokyo', 'Europe/Moscow')).toBe('Europe/Moscow');
    expect(resolveTimeZone('profile-first', 'Mars/Base', 'Europe/Moscow')).toBe('Europe/Moscow');
    expect(resolveTimeZone('profile-first', null, undefined)).toBe(Intl.DateTimeFormat().resolvedOptions().timeZone);
    expect(isValidTimeZone('')).toBe(false);
  });

  it('the provider formats in the zone of the policy and follows the language', () => {
    function Clock() {
      const f = useFormat();
      return <p data-testid="clock">{f.time('2026-12-01T21:30:00Z')}|{f.timeZone}</p>;
    }
    render(<I18nProvider timeZonePolicy="company-first" strict profileTimeZone="Asia/Tokyo" companyTimeZone="Europe/Moscow"><Clock /></I18nProvider>);
    expect(screen.getByTestId('clock').textContent).toBe('00:30|Europe/Moscow');
  });
});

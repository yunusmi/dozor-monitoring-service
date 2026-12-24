import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { allMessages, plural, t, type MessageKey } from './index';

// Values that are names or code in both languages, and the language switch (it is written in the other language on purpose).
const NOT_TRANSLATED = new Set<string>(['lang.switch', 'lang.switchLabel', 'subscribe.email', 'subscribe.rss', 'footer.rss', 'subscribe.emailPlaceholder']);
const CYRILLIC = /[А-Яа-яЁё]/;
/** Only placeholders and punctuation ("{date}: {state}"): nothing to translate. */
const wordless = (value: string): boolean => !/[A-Za-zА-Яа-яЁё]/.test(value.replace(/\{\w+\}/g, '').replace(/\bUTC\b/, ''));
const srcDir = join(import.meta.dirname, '..');

function files(dir: string, ext: RegExp): string[] {
  return readdirSync(dir).flatMap((entry) => {
    const full = join(dir, entry);
    return statSync(full).isDirectory() ? files(full, ext) : ext.test(entry) ? [full] : [];
  });
}

describe('i18n dictionaries', () => {
  it('English has exactly the Russian keys and no empty value', () => {
    const ruKeys = Object.keys(allMessages('ru')).sort();
    expect(Object.keys(allMessages('en')).sort()).toEqual(ruKeys);
    for (const locale of ['ru', 'en'] as const) {
      for (const key of ruKeys) expect(t(locale, key as MessageKey).trim(), `${locale}:${key}`).not.toBe('');
    }
  });

  it('every Russian value has Cyrillic and no English value has it (names and the switch excepted)', () => {
    for (const [key, value] of Object.entries(allMessages('ru'))) if (!NOT_TRANSLATED.has(key) && !wordless(value)) expect(value, key).toMatch(CYRILLIC);
    for (const [key, value] of Object.entries(allMessages('en'))) if (!NOT_TRANSLATED.has(key) && !wordless(value)) expect(value, key).not.toMatch(CYRILLIC);
  });

  it('uses the same placeholders in both languages', () => {
    const names = (value: string): string[] => [...value.matchAll(/\{(\w+)\}/g)].map((m) => m[1]!).sort();
    for (const [key, value] of Object.entries(allMessages('ru'))) expect(names(allMessages('en')[key as MessageKey]), key).toEqual(names(value));
  });

  it('every key used in the source exists, and the C1/Q1/EN5 texts are the mockup ones', () => {
    const keys = new Set(Object.keys(allMessages('ru')));
    for (const file of files(srcDir, /\.(astro|ts)$/).filter((f) => !f.endsWith('.test.ts') && !/[\\/]i18n[\\/]/.test(f))) {
      for (const match of readFileSync(file, 'utf8').matchAll(/\bt\([^,]+,\s*'([\w.]+)'/g)) expect(keys.has(match[1]!), `${file}: ${match[1]}`).toBe(true);
    }
    expect(t('ru', 'footer.poweredBy')).toBe('Работает на Dozor');
    expect(t('en', 'footer.poweredBy')).toBe('Powered by Dozor');
    expect(t('ru', 'history.title')).toBe('Прошлые инциденты');
    expect(t('ru', 'subscribe.title')).toBe('Узнавать о сбоях первым');
    expect(t('ru', 'state.partial_outage')).toBe('Частичный сбой');
    expect(t('en', 'state.partial_outage')).toBe('Partial outage');
    expect(t('en', 'header.subscribe')).toBe('Subscribe');
  });

  it('fills placeholders and plural forms', () => {
    expect(t('ru', 'meta.title', { name: 'acme' })).toBe('acme: статус сервисов');
    expect(t('ru', 'meta.title')).toBe('{name}: статус сервисов');
    expect([1, 2, 5, 21].map((n) => plural('ru', 'day', n))).toEqual(['1 день', '2 дня', '5 дней', '21 день']);
    expect([1, 2].map((n) => plural('en', 'day', n))).toEqual(['1 day', '2 days']);
  });
});

describe('source hygiene', () => {
  it('has no hard-coded Cyrillic text in components, layouts and pages', () => {
    for (const file of files(srcDir, /\.astro$/)) {
      const code = readFileSync(file, 'utf8').replace(/^\s*\/\/.*$/gm, '');
      expect(code, file).not.toMatch(CYRILLIC);
    }
  });

  it('ships no script and names no external host other than dozor.run', () => {
    for (const file of files(srcDir, /\.(astro|ts|css)$/).filter((f) => !f.endsWith('.test.ts') && !/[\\/]test[\\/]/.test(f))) {
      const text = readFileSync(file, 'utf8');
      expect(text, file).not.toMatch(/<script/i);
      for (const match of text.matchAll(/https?:\/\/[^\s"'`)}/]+/g)) expect(match[0], file).toMatch(/^https?:\/\/(?:dozor\.run|localhost:3000)$/);
    }
  });
});

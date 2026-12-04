import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { allMessages, localePath, t, type MessageKey } from './index';
import { barKinds, BAR_COUNT, HERO_ROWS } from '../lib/content';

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

  it('Russian values contain Cyrillic, English values do not (except the language switch label)', () => {
    for (const [key, value] of Object.entries(allMessages('en'))) {
      if (key === 'lang.switchLabel' || key === 'lang.switch') continue;
      expect(value, key).not.toMatch(/[А-Яа-яЁё]/);
    }
    expect(t('ru', 'hero.title')).toMatch(/[А-Яа-яЁё]/);
  });

  it('says nothing about prices or plans (the service is free, no tariffs)', () => {
    const forbidden = /₽|\$|€|руб|тариф|стоимост|цен[аы]|pric|\bplan\b|\bplans\b|subscription fee|per month/i;
    for (const locale of ['ru', 'en'] as const) {
      for (const [key, value] of Object.entries(allMessages(locale))) expect(value, `${locale}:${key}`).not.toMatch(forbidden);
    }
  });

  it('does not print uptime percentages', () => {
    for (const locale of ['ru', 'en'] as const) {
      for (const [key, value] of Object.entries(allMessages(locale))) expect(value, `${locale}:${key}`).not.toMatch(/\d[.,]?\d*\s?%/);
    }
  });
});

describe('localePath', () => {
  it('keeps Russian at the root and puts English under /en', () => {
    expect(localePath('ru', '/')).toBe('/');
    expect(localePath('en', '/')).toBe('/en/');
    expect(localePath('en', '/docs/api/')).toBe('/en/docs/api/');
    expect(() => localePath('en', 'docs')).toThrow();
  });
});

describe('hero sample', () => {
  it('draws 60 bars per row and marks the failed interval', () => {
    for (const row of HERO_ROWS) expect(barKinds(row)).toHaveLength(BAR_COUNT);
    expect(barKinds(HERO_ROWS[0]!)[59]).toBe('down');
  });
});

describe('source hygiene', () => {
  const pages = files(srcDir, /\.astro$/);

  it('has no hard-coded Cyrillic text in components and pages', () => {
    for (const file of pages) expect(readFileSync(file, 'utf8'), file).not.toMatch(/[А-Яа-яЁё]/);
  });

  it('loads nothing from an external host (CDN fonts, icon fonts, trackers)', () => {
    const sources = files(srcDir, /\.(astro|ts|css)$/).filter((file) => !file.endsWith('.test.ts'));
    for (const file of sources) {
      const text = readFileSync(file, 'utf8').replace(/https:\/\/(dozor\.dev|gateway\.example\.com|stage\.gateway\.example\.com)/g, '');
      expect(text, file).not.toMatch(/(?:src|href)=["']https?:\/\//);
      expect(text, file).not.toMatch(/@import\s+url\(\s*["']?https?:/);
      expect(text, file).not.toMatch(/unpkg|googleapis|gstatic|cdn\.|googletagmanager|analytics/i);
    }
  });
});

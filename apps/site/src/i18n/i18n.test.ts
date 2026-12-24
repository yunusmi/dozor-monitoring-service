import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { allMessages, localePath, t, type MessageKey } from './index';
import { barKinds, BAR_COUNT, HERO_ROWS } from '../lib/content';

// Russian values that are brand names, product names or code and so carry no Cyrillic.
const NOT_TRANSLATED = new Set<string>(['brand.name', 'docs.brand', 'docs.code.terraform', 'docs.code.curl', 'lang.switch', 'lang.switchLabel', 'checks.http', 'checks.postgres', 'checks.redis', 'checks.rabbitmq', 'checks.kafka', 'checks.tcp', 'checks.dns', 'checks.cron', 'checks.kubernetes', 'footer.api']);
const CYRILLIC = /[А-Яа-яЁё]/;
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

  it('every Russian value has Cyrillic (brand names and code excepted) and no English value has it', () => {
    for (const [key, value] of Object.entries(allMessages('ru'))) {
      if (NOT_TRANSLATED.has(key)) continue;
      expect(value, key).toMatch(CYRILLIC);
    }
    for (const [key, value] of Object.entries(allMessages('en'))) {
      if (NOT_TRANSLATED.has(key)) continue;
      expect(value, key).not.toMatch(CYRILLIC);
    }
  });

  it('says nothing about prices or plans (the service is free, no tariffs)', () => {
    const forbidden = /₽|\$|€|руб|тариф|стоимост|цен[аы]|pric|\bplans?\b|subscription fee|per month/i;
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
  it('has no hard-coded Cyrillic text in components and pages', () => {
    for (const file of files(srcDir, /\.astro$/)) expect(readFileSync(file, 'utf8'), file).not.toMatch(CYRILLIC);
  });

  it('mentions no external host: CDN fonts, icon fonts, trackers, @import, URLs inside expressions', () => {
    // dozor.run and example.com appear only in docs samples and the default origin.
    const allowedHost = /^https?:\/\/(?:(?:app\.)?dozor\.run|(?:stage\.)?gateway\.example\.com)$/;
    const sources = files(srcDir, /\.(astro|ts|css)$/).filter((file) => !file.endsWith('.test.ts'));
    for (const file of sources) {
      const text = readFileSync(file, 'utf8');
      for (const match of text.matchAll(/https?:\/\/[^\s"'`)}/]+/g)) expect(match[0], file).toMatch(allowedHost);
      expect(text, file).not.toMatch(/unpkg|googleapis|gstatic|googletagmanager|analytics/i);
    }
  });
});

describe('built site', () => {
  it('has lang, canonical and absolute hreflang links on every page and loads no external host', async () => {
    const { build } = await import('astro');
    const out = mkdtempSync(join(tmpdir(), 'dozor-site-'));
    // Pin the public origins (process env wins over a local env file) so the assertions below do not depend on the machine.
    const saved = { app: process.env['PUBLIC_APP_URL'], site: process.env['PUBLIC_SITE_URL'] };
    process.env['PUBLIC_APP_URL'] = '';
    process.env['PUBLIC_SITE_URL'] = '';
    try {
      await build({ root: join(srcDir, '..'), outDir: out, logLevel: 'silent' });
      const pages: Record<string, { lang: string; path: string }> = {
        'index.html': { lang: 'ru', path: '/' },
        'en/index.html': { lang: 'en', path: '/en/' },
        'docs/api/index.html': { lang: 'ru', path: '/docs/api/' },
        'en/docs/api/index.html': { lang: 'en', path: '/en/docs/api/' },
      };
      for (const [file, expected] of Object.entries(pages)) {
        const html = readFileSync(join(out, file), 'utf8');
        expect(html, file).toContain('href="https://app.dozor.run/');
        expect(html, file).toContain('<link rel="canonical" href="https://dozor.run/');
        expect(html, file).toContain(`<html lang="${expected.lang}"`);
        expect(html, file).toMatch(new RegExp(`<link rel="canonical" href="https://[^"/]+${expected.path}"`));
        expect(html, file).toMatch(/hreflang="ru" href="https:\/\/[^"/]+\/(?:docs\/api\/)?"/);
        expect(html, file).toMatch(/hreflang="en" href="https:\/\/[^"/]+\/en\//);
        expect(html, file).toMatch(/hreflang="x-default" href="https:\/\//);
        // T-483: the brand's favicon and share card (absolute, from the site URL), and the logo instead of the old eye
        expect(html, file).toContain('<link rel="icon" href="/favicon.ico"');
        expect(html, file).toMatch(/<meta property="og:image" content="https:\/\/[^"/]+\/og-image-1200x630\.png"/);
        expect(html, file).toMatch(/<meta name="twitter:image" content="https:\/\/[^"/]+\/og-image-1200x630\.png"/);
        expect(html, file).toContain('class="dz-brand dz-logo dz-brand-theme"');
        for (const asset of ['favicon.ico', 'apple-touch-icon.png', 'og-image-1200x630.png']) expect(existsSync(join(out, asset)), asset).toBe(true);
        // every absolute URL outside canonical/alternate links must be a dozor.run link (app and sign-in buttons)
        const rest = html.replace(/<link rel="(?:canonical|alternate)"[^>]*>/g, '');
        for (const match of rest.matchAll(/(?:src|href|action)="(https?:\/\/[^"]+)"/g)) expect(match[1], file).toMatch(/^https:\/\/(?:app\.)?dozor\.run(?:\/|$)/);
        expect(html, file).not.toMatch(/<script[^>]+src="https?:/);
      }
      for (const css of files(out, /\.css$/)) expect(readFileSync(css, 'utf8'), css).not.toMatch(/https?:\/\//);
    } finally {
      for (const [name, value] of [['PUBLIC_APP_URL', saved.app], ['PUBLIC_SITE_URL', saved.site]] as const) {
        if (value === undefined) delete process.env[name];
        else process.env[name] = value;
      }
      rmSync(out, { recursive: true, force: true });
    }
  }, 120_000);
});

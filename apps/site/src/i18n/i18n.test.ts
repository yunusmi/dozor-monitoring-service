import { execFileSync } from 'node:child_process';
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { allMessages, localePath, t, type MessageKey } from './index';
import { guidePaths, guides } from './guides';
import { settings } from './settings';

// Russian values that are brand names, product names or code and so carry no Cyrillic.
const NOT_TRANSLATED = new Set<string>(['brand.name', 'docs.brand', 'docs.code.terraform', 'docs.code.curl', 'lang.switch', 'lang.switchLabel', 'footer.api']);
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
    // T-510: the owner's landing texts (TEXTS.md) say that there are no plans; only these exact phrases may name them
    const noPlans = /без карты и тарифов|тарифов у облака нет|no pricing plans|no paid plans/g;
    for (const locale of ['ru', 'en'] as const) {
      for (const [key, value] of Object.entries(allMessages(locale))) expect(value.replace(noPlans, ''), `${locale}:${key}`).not.toMatch(forbidden);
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

describe('source hygiene', () => {
  it('has no hard-coded Cyrillic text in components and pages', () => {
    for (const file of files(srcDir, /\.astro$/)) expect(readFileSync(file, 'utf8'), file).not.toMatch(CYRILLIC);
  });

  it('mentions no external host: CDN fonts, icon fonts, trackers, @import, URLs inside expressions', () => {
    // dozor.run and example.com appear only in docs samples and the default origin; the landing (T-510) links the demo, the code
    // on GitHub and the author's site.
    const allowedHost = /^https?:\/\/(?:(?:(?:app|docs|demo|get)\.)?dozor\.run|(?:stage\.)?gateway\.example\.com|github\.com|yunus-mil\.io)$/;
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
    const root = mkdtempSync(join(tmpdir(), 'dozor-site-'));
    const out = join(root, 'dist');
    // Pin the public origins (process env wins over a local env file) so the assertions below do not depend on the machine.
    const saved = { app: process.env['PUBLIC_APP_URL'], site: process.env['PUBLIC_SITE_URL'] };
    process.env['PUBLIC_APP_URL'] = '';
    process.env['PUBLIC_SITE_URL'] = '';
    try {
      await build({ root: join(srcDir, '..'), outDir: out, logLevel: 'silent' });
      const pages = new Map<string, { lang: 'ru' | 'en'; url: string; html: string }>();
      for (const lang of ['ru', 'en'] as const) {
        const prefix = lang === 'ru' ? '' : 'en/';
        const load = (file: string, url: string) => {
          pages.set(file, { lang, url, html: readFileSync(join(out, file), 'utf8') });
        };
        load(prefix + 'index.html', 'https://dozor.run/' + prefix);
        // T-511: the legal pages live on dozor.run next to the landing
        for (const legal of ['privacy', 'terms']) load(prefix + legal + '/index.html', 'https://dozor.run/' + prefix + legal + '/');
        for (const key of [...guidePaths, 'api']) {
          const suffix = key === '' ? '' : key + '/';
          load(prefix + 'docs/' + suffix + 'index.html', 'https://docs.dozor.run/' + prefix + suffix);
        }
      }
      const release = join(root, 'split');
      execFileSync(process.execPath, [join(srcDir, '../../../infra/prod/site/split.mjs'), release, out]);
      for (const { url, html } of pages.values()) {
        const { host, pathname } = new URL(url);
        expect(readFileSync(join(release, host, pathname, 'index.html'), 'utf8') === html, url).toBe(true);
        expect(existsSync(join(release, host, 'favicon.ico'))).toBe(true);
      }
      const targets = new Map([...pages.values()].map(({ url, html }) => [url, html]));
      for (const [file, { lang, url, html }] of pages) {
        if (new URL(url).hostname === 'docs.dozor.run') {
          const footer = html.match(/<footer\b[^>]*>([\s\S]*?)<\/footer>/)?.[1];
          for (const legal of ['privacy', 'terms']) {
            const dest = 'https://dozor.run/' + (lang === 'en' ? 'en/' : '') + legal + '/';
            expect(footer, file).toContain('href="' + dest + '"');
            expect(targets.has(dest), dest).toBe(true);
          }
        }
        expect(html, file).toContain('href="https://app.dozor.run/');
        expect(html, file).toContain('<link rel="canonical" href="' + url + '"');
        expect(html, file).toContain('<html lang="' + lang + '"');
        expect(html, file).toContain('href="https://docs.dozor.run/' + (lang === 'en' ? 'en/' : '') + '"');
        expect(html, file).not.toMatch(/Russia or|России или|два региона|two regions|data region/i);
        for (const alternate of ['ru', 'en', 'x-default']) expect(html, file).toContain('hreflang="' + alternate + '"');
        for (const [, href] of html.matchAll(/href="([^"]+)"/g)) {
          const dest = new URL(href!, url);
          if (!['docs.dozor.run', 'dozor.run'].includes(dest.host) || !dest.pathname.endsWith('/')) continue;
          const target = targets.get(dest.origin + dest.pathname);
          expect(target !== undefined, file + ' → ' + href).toBe(true);
          if (dest.hash) expect(target, file).toContain('id="' + dest.hash.slice(1) + '"');
        }
        expect(html).toContain('dozor.loader');
        expect(html).toContain('class="dzl-logo"');
        expect(html.includes('class="dzl dzl-short"')).toBe(new URL(url).hostname === 'docs.dozor.run');
        // T-483: the brand's favicon and share card (absolute, from the site URL), and the logo instead of the old eye
        expect(html, file).toContain('<link rel="icon" href="/favicon.ico"');
        expect(html, file).toMatch(/<meta property="og:image" content="https:\/\/[^"/]+\/og-image-1200x630\.png"/);
        expect(html, file).toMatch(/<meta name="twitter:image" content="https:\/\/[^"/]+\/og-image-1200x630\.png"/);
        expect(html, file).toContain('class="dz-brand dz-logo dz-brand-theme"');
        for (const asset of ['favicon.ico', 'apple-touch-icon.png', 'og-image-1200x630.png']) expect(existsSync(join(out, asset)), asset).toBe(true);
        // every absolute URL outside canonical/alternate links must be a dozor.run link (app, docs, demo) or, on the landing (T-510),
        // the code on GitHub or the author's site
        const rest = html.replace(/<link rel="(?:canonical|alternate)"[^>]*>/g, '');
        for (const match of rest.matchAll(/(?:src|href|action)="(https?:\/\/[^"]+)"/g)) {
          expect(match[1], file).toMatch(/^https:\/\/(?:(?:(?:app|docs|demo)\.)?dozor\.run|github\.com\/yunusmi|yunus-mil\.io)(?:\/|$)/);
        }
        expect(html, file).not.toMatch(/<script[^>]+src="https?:/);
      }
      for (const css of files(out, /\.css$/)) expect(readFileSync(css, 'utf8'), css).not.toMatch(/https?:\/\//);
    } finally {
      for (const [name, value] of [['PUBLIC_APP_URL', saved.app], ['PUBLIC_SITE_URL', saved.site]] as const) {
        if (value === undefined) delete process.env[name];
        else process.env[name] = value;
      }
      rmSync(root, { recursive: true, force: true });
    }
  }, 120_000);
});

it('documents each example configuration setting once without loading deployed settings', () => {
  const example = readFileSync(join(srcDir, '../../../infra/prod/environment.example'), 'utf8');
  const expected = [...example.matchAll(/^([A-Z0-9_]+)=/gm)].map((match) => match[1]);
  const names = settings.flatMap((section) => section.rows.flatMap((row) => row.names));
  expect(names.sort()).toEqual(expected.sort());
  expect(new Set(names).size).toBe(names.length);
});

it('distinguishes the pinned installer, registry access and local image builds in both languages', () => {
  const script = readFileSync(join(srcDir, '../../../infra/install/install.sh'), 'utf8');
  const version = /^version=(v[0-9a-z.-]+)$/m.exec(script)?.[1];
  expect(version).toBeTruthy();
  for (const locale of ['ru', 'en'] as const) {
    const install = guides.install.steps.map((step) => step.body[locale]).join(' ');
    for (const term of [version!, 'get.dozor.run', 'GHCR', 'docker login ghcr.io', 'DOZOR_IMAGE_PREFIX', 'DOZOR_REGIONS', 'CLOUD_PROBE_DENY_CIDRS', 'SMTP_URL', 'MAIL_FROM', 'PUBLIC_URL']) {
      expect(install).toContain(term);
    }
    const regions = settings.flatMap((group) => group.rows).find((row) => row.names.includes('DOZOR_REGIONS'));
    expect(regions?.note[locale]).toContain('ru,eu');
    expect(regions?.note[locale]).toContain('eu,ru');
    expect(guides.agent.steps.some((step) => step.body[locale].includes('get.dozor.run/agent'))).toBe(true);
  }
});

describe('daytime landing scenario', () => {
  it('keeps the confirmation, different shift roles and night FAQ before the stores question', () => {
    for (const locale of ['ru', 'en'] as const) {
      expect(t(locale, 'phone.confirmed')).toBe(locale === 'ru' ? '503 подтверждён' : '503 confirmed');
      expect(t(locale, 'night.next')).not.toBe(t(locale, 'night.off'));
      expect(t(locale, 'faq.6.q')).toMatch(/ночью|at night/);
      expect(t(locale, 'faq.7.q')).toMatch(/сторах|stores/);
      expect(t(locale, 'phone.muted.kicker')).toContain('14:22');
      expect(t(locale, 'feed.downMeta')).toContain('14:12');
    }
  });
});

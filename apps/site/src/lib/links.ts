import { localePath, type Locale } from '../i18n';

// Public build-time settings of the static site (no secrets). Both variables are declared in turbo.json (build env) so turbo's strict
// env mode does not drop them.
//  - PUBLIC_APP_URL: where the product app lives; the sign-in and sign-up buttons point at it.
//  - PUBLIC_SITE_URL: origin of this marketing site, used for canonical and hreflang links.
const DEFAULT_ORIGINS = { PUBLIC_APP_URL: 'https://app.dozor.run', PUBLIC_SITE_URL: 'https://dozor.run' };

function origin(name: 'PUBLIC_APP_URL' | 'PUBLIC_SITE_URL'): string {
  const configured: unknown = import.meta.env[name];
  const value = typeof configured === 'string' && configured.trim() !== '' ? configured.trim() : DEFAULT_ORIGINS[name];
  return value.replace(/\/+$/, '');
}

// External links of the landing (T-510, LANDING.md): the public demo, the code, the author's profile and site.
export const DEMO_URL = 'https://demo.dozor.run/';
export const REPO_URL = 'https://github.com/yunusmi/dozor-monitoring-service';
export const GITHUB_PROFILE_URL = 'https://github.com/yunusmi';
export const authorUrl = (locale: Locale): string => (locale === 'en' ? 'https://yunus-mil.io/en/' : 'https://yunus-mil.io');

export const appUrl = (): string => origin('PUBLIC_APP_URL');
export const siteUrl = (): string => origin('PUBLIC_SITE_URL');

// Keep the /docs/ tree usable under the same origin when self-hosting.
export function docsUrl(locale: Locale, suffix = ''): string {
  const site = siteUrl();
  return site === DEFAULT_ORIGINS.PUBLIC_SITE_URL
    ? 'https://docs.dozor.run' + localePath(locale, '/' + suffix)
    : site + localePath(locale, '/docs/' + suffix);
}

export const pageUrl = (locale: Locale, path: string): string => path.startsWith('/docs/')
  ? docsUrl(locale, path.slice('/docs/'.length))
  : siteUrl() + localePath(locale, path);

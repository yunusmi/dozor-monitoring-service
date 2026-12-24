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

export const appUrl = (): string => origin('PUBLIC_APP_URL');
export const siteUrl = (): string => origin('PUBLIC_SITE_URL');

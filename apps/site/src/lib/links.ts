// Where the product app lives. The marketing site is static and carries no secrets; PUBLIC_APP_URL (build-time, public) points the
// sign-in and sign-up buttons at the real app host. The spec fixes only the production host, dozor.dev (CONTEXT.md).
const DEFAULT_APP_URL = 'https://dozor.dev';

export function appUrl(): string {
  const configured: unknown = import.meta.env['PUBLIC_APP_URL'];
  return typeof configured === 'string' && configured !== '' ? configured : DEFAULT_APP_URL;
}

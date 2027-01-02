/**
 * Pure parts of the tab title counter and the tab icon (M13, T-483). What the shell reads of the open incidents and which of them are new
 * is in watch.ts (lazy, with DesktopAlerts.tsx and the incident card); the live favicon of the brand is favicon.tsx.
 */
const COUNTER = /^\(\d+\+?\) /;

/** "(1) Dozor": the counter of the M13 mockup in front of the page title; at most "(99+)". Zero gives the plain title. */
export function counterTitle(title: string, count: number): string {
  const base = title.replace(COUNTER, '');
  if (!(count > 0)) return base;
  return `(${count > 99 ? '99+' : String(Math.floor(count))}) ${base}`;
}

/**
 * The live favicon of the brand 'Signal D' (design_handoffs/dozor-brand, T-483): files of public/ (the CSP allows img-src 'self').
 * ok: the calm grey dot; incident: the accent dot; offline: the whole mark in the grey of "no link".
 */
export const FAVICON = { ok: '/favicon-ok.svg', incident: '/favicon-incident.svg', offline: '/favicon-offline.svg' } as const;
export type FaviconStatus = keyof typeof FAVICON;
/** The icon of a desktop notification: PNG, the format every browser shows there. */
export const NOTIFICATION_ICON = '/icon-192.png';

/**
 * No link beats everything (the count may be stale then); otherwise open incidents make it the incident icon. `link` is the live
 * link of the tab (api/link.ts): only `down` (lost, reconnecting) counts as no link; not connected yet or refused says nothing.
 */
export function faviconStatus(input: { readonly open: number; readonly online: boolean; readonly link: 'live' | 'down' | 'unknown' }): FaviconStatus {
  if (!input.online || input.link === 'down') return 'offline';
  return input.open > 0 ? 'incident' : 'ok';
}

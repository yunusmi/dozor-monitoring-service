import { useEffect } from 'react';
import { useOnline } from '../../features/states/useOnline';
import { useLinkState } from '../api/link';
import type { RegisteredNav } from '../features/registry';
import { useServices } from '../services';
import { FAVICON, faviconStatus, type FaviconStatus } from './alerts';
import { useTitleCounter } from './title-counter';

const noBadge = (): undefined => undefined;

/** The svg icon of index.html (`data-dozor-status`); the .ico before it is only for browsers without svg icons. */
function statusLink(): HTMLLinkElement | null {
  return document.head.querySelector<HTMLLinkElement>('link[rel="icon"][data-dozor-status]');
}

function setFavicon(status: FaviconStatus): void {
  const link = statusLink();
  if (link === null || link.dataset['dozorStatus'] === status) return;
  link.href = FAVICON[status];
  link.dataset['dozorStatus'] = status;
}

/**
 * T-483: the live favicon of the panel. favicon-offline while the browser has no network or the live link is lost, favicon-incident
 * while incidents are open (the incidents badge of the current environment), favicon-ok otherwise; and "(N) <title>" for N open
 * incidents. Back to ok and the plain title when the shell goes (sign-out).
 */
export function useStatusFavicon(): FaviconStatus {
  const { registry } = useServices();
  // the nav entry whose badge counts the open incidents (features/incidents useOpenBadge). The registry is fixed for the life of the
  // app, so the hook called here is always the same one.
  const useBadge: NonNullable<RegisteredNav['useBadge']> = registry.navigation.find((n) => n.openIncidents === true)?.useBadge ?? noBadge;
  const raw = useBadge();
  const count = typeof raw === 'object' && raw !== null ? raw.count : raw;
  const open = count !== undefined && Number.isFinite(count) && count > 0 ? Math.floor(count) : 0;
  const online = useOnline();
  const link = useLinkState();
  const status = faviconStatus({ open, online, link });
  useEffect(() => { setFavicon(status); }, [status]);
  useEffect(() => () => { setFavicon('ok'); }, []);
  useTitleCounter(open);
  return status;
}

/** Renders nothing; mounted by the shell inside a boundary (a badge that throws costs the live favicon, never the panel). */
export function StatusFavicon() {
  useStatusFavicon();
  return null;
}

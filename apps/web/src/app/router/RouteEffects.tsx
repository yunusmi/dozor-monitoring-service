import { useRouterState } from '@tanstack/react-router';
import { useEffect, useRef, useState } from 'react';
import { appMessages } from '../i18n/app-messages';
import { usePageTitle } from './title';

/** Where the skip link and the focus after navigation go. */
export const MAIN_ID = 'main';

function focusMain(): void {
  document.getElementById(MAIN_ID)?.focus();
}

export function SkipLink() {
  const t = appMessages.useT();
  return (
    <a
      className="app-skip"
      href={`#${MAIN_ID}`}
      onClick={(e) => {
        // A plain hash change would go through the router; moving focus is all that is wanted.
        e.preventDefault();
        focusMain();
      }}
    >
      {t('skipToContent')}
    </a>
  );
}

/**
 * Per-navigation accessibility: the document title follows the page, and after a navigation focus moves to <main> and the new
 * title is announced through a polite live region (a single page app does not reload, so nothing else tells a screen reader).
 */
export function RouteEffects() {
  const t = appMessages.useT();
  const title = usePageTitle();
  const { pathname, idle } = useRouterState({ select: (s) => ({ pathname: s.location.pathname, idle: s.status === 'idle' }) });
  const handled = useRef(pathname);
  const [announcement, setAnnouncement] = useState('');

  useEffect(() => {
    document.title = title === null ? t('brand') : t('pageOf', { title });
  }, [title, t]);

  useEffect(() => {
    if (!idle || handled.current === pathname) return;
    handled.current = pathname;
    focusMain();
    setAnnouncement(title ?? '');
  }, [pathname, idle, title]);

  return <div role="status" aria-live="polite" className="dz-sr-only">{announcement}</div>;
}

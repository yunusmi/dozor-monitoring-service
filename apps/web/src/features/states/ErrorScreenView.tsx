import { Button, ButtonLink } from '@dozor/ui/button';
import { ERROR_PAGE_CODE, ERROR_PAGE_CONTACT, ERROR_PAGE_TEXTS, ErrorPage, formatCountdown, parseRetryAfter, type ErrorPageKind } from '@dozor/ui/error-page';
import { useRouter, useRouterState } from '@tanstack/react-router';
import { useEffect, useState, type ReactNode } from 'react';
import { ApiError } from '../../app/api/errors';
import { useI18n } from '../../app/i18n/context';
import { defineMessages } from '../../app/i18n/messages';
import { safeNextPath } from '../../app/router/guards';
import { useServices } from '../../app/services';
import type { ErrorKind, ErrorScreenProps } from './ErrorScreen';
import { useErrorTitle } from './errorTitle';
import { messages } from './messages';
import { useAutoRetry, useOnOnline, useWait } from './useCountdown';
import { useOnline } from './useOnline';

// The body of ErrorScreen: a chunk of its own (the picture, the countdowns, the pages), so the first load of the panel stays within its
// budget. ErrorScreen loads it right after the panel starts (preloadErrorScreen), so it is in memory before any file of the release can
// go missing or the network can drop.

/** The words of the pages (ERRORS.md), in the i18n layer; a bundle of this chunk, checked like every bundle (states.test.tsx). */
export const pageMessages = defineMessages('error-pages', { ru: ERROR_PAGE_TEXTS.ru, en: ERROR_PAGE_TEXTS.en });

const TAB_TITLE = {
  notFound: 'tabNotFound',
  forbidden: 'tabForbidden',
  noCompany: 'noCompanyTitle',
  signedOut: 'tabSignedOut',
  gone: 'tabGone',
  rateLimited: 'tabRateLimited',
  server: 'tabServer',
  unavailable: 'tabUnavailable',
  maintenance: 'tabMaintenance',
  offline: 'tabOffline',
  update: 'tabUpdate',
} as const satisfies Record<ErrorKind, string>;

function retryAfterOf(error: unknown): number {
  return parseRetryAfter(error instanceof ApiError ? error.headers.get('retry-after') : null);
}

function useInShell(): boolean {
  return useRouterState({ select: (s) => s.matches.some((m) => m.routeId === '/shell' && m.status === 'success') });
}

/** The sign-in address that brings the person back here (the router guard's own check of the return address). */
function useSignInHref(): string | null {
  const { registry } = useServices();
  const href = useRouterState({ select: (s) => s.location.href });
  const login = registry.routes.find((r) => r.access.kind === 'public' && r.path === '/login');
  if (login === undefined) return null;
  const next = safeNextPath(href);
  return next === null || next === login.path || next.startsWith(`${login.path}?`) ? login.path : `${login.path}?next=${encodeURIComponent(next)}`;
}

/**
 * The 500 page of the whole window when the router itself went down (App.tsx): no router, no session, no menu. "Повторить" reloads the
 * page; the tab title is set here, the router's title hook is gone with the router.
 */
export function CrashScreen() {
  const t = pageMessages.useT();
  const { locale, setLocale } = useI18n();
  const tab = t('tabServer');
  useEffect(() => { document.title = `${tab} · Dozor`; }, [tab]);
  const other = locale === 'ru' ? 'en' : 'ru';
  return (
    <main className="app-bare" id="main" tabIndex={-1}>
      <ErrorPage
        kind="server"
        title={t('serverTitle')}
        text={t('serverText')}
        actions={
          <>
            <Button variant="primary" onClick={() => { window.location.reload(); }}>{t('actionRetry')}</Button>
            <ButtonLink variant="secondary" href={`mailto:${ERROR_PAGE_CONTACT}`}>{t('actionContact')}</ButtonLink>
          </>
        }
        placement="screen"
        headingLevel={1}
        footStart={t('errorCode', { code: 500 })}
        footEnd={<a href={`mailto:${ERROR_PAGE_CONTACT}`}>{ERROR_PAGE_CONTACT}</a>}
        topEnd={
          <button type="button" className="dze-lang" lang={other} onClick={() => { setLocale(other); }}>
            {t('otherLanguage')}
          </button>
        }
      />
    </main>
  );
}

export default function ErrorScreenOf({ kind, entity = 'page', backTo, onRetry, headingLevel, placement, error, retryAfter, until, requestNewTo }: ErrorScreenProps) {
  const t = pageMessages.useT();
  const st = messages.useT();
  const { locale, setLocale } = useI18n();
  const router = useRouter();
  const online = useOnline();
  const inShell = useInShell();
  const signInHref = useSignInHref();
  const href = useRouterState({ select: (s) => s.location.href });
  const [tried, setTried] = useState(false);
  const where = placement ?? (inShell ? 'panel' : 'screen');
  const level = headingLevel ?? (where === 'panel' ? 2 : 1);
  const incident = kind === 'notFound' && entity === 'incident';
  const tab = incident ? 'tabIncidentNotFound' : TAB_TITLE[kind];
  useErrorTitle(level > 2 ? null : tab === 'noCompanyTitle' ? st(tab) : t(tab));

  const go = (href: string) => () => { void router.navigate({ href }); };
  const home = go(backTo ?? (incident ? '/incidents' : '/'));
  const back = (): void => {
    // the router follows the browser's own step back (popstate); a page opened in a new tab has nowhere to go back to
    if (window.history.length > 1) window.history.back();
    else home();
  };
  const reload = (): void => { window.location.reload(); };
  const retry = onRetry ?? reload;

  // timers of the pages that wait (they run only for their kind: the hooks are cheap and idle otherwise)
  const wait = useWait(kind === 'rateLimited' ? (retryAfter ?? retryAfterOf(error)) : 0);
  const auto = useAutoRetry(() => { if (navigator.onLine) retry(); }, kind === 'unavailable' || kind === 'maintenance', href);
  useOnOnline(() => { if (kind === 'offline') retry(); });

  const pageKind: ErrorPageKind = kind === 'noCompany' ? 'forbidden' : kind;
  const code = kind === 'noCompany' ? null : ERROR_PAGE_CODE[kind];
  let title: string;
  let text: string;
  let announce: string | undefined;
  let actions: ReactNode = null;
  const primary = (label: string, onClick: () => void, disabled = false) => (
    <Button variant="primary" onClick={onClick} disabled={disabled}>{label}</Button>
  );
  const secondary = (label: string, onClick: () => void) => <Button variant="secondary" onClick={onClick}>{label}</Button>;

  switch (kind) {
    case 'notFound':
      title = t(incident ? 'notFoundIncidentTitle' : 'notFoundTitle');
      text = t(incident ? 'notFoundIncidentText' : 'notFoundText');
      actions = <>{primary(t(incident ? 'actionIncidents' : 'actionHome'), home)}{secondary(t('actionBack'), back)}</>;
      break;
    case 'forbidden':
      title = t('forbiddenTitle');
      text = t('forbiddenText');
      actions = <>{primary(t('actionHome'), home)}{secondary(t('actionBack'), back)}</>;
      break;
    case 'noCompany':
      title = st('noCompanyTitle');
      text = st('noCompanyText');
      break;
    case 'signedOut':
      title = t('signedOutTitle');
      text = t('signedOutText');
      if (signInHref !== null) actions = primary(t('actionSignIn'), go(signInHref));
      break;
    case 'gone':
      title = t('goneTitle');
      text = t('goneText');
      actions = requestNewTo === undefined ? primary(t('actionSignIn'), go('/login')) : primary(t('actionRequestNew'), go(requestNewTo));
      break;
    case 'rateLimited':
      title = t('rateLimitedTitle');
      text = t('rateLimitedText', { t: formatCountdown(wait.left) });
      announce = t('rateLimitedText', { t: formatCountdown(retryAfter ?? retryAfterOf(error)) });
      actions = primary(t('actionRetry'), retry, !wait.ready);
      break;
    case 'server':
      title = t('serverTitle');
      text = t('serverText');
      actions = (
        <>
          {primary(t('actionRetry'), onRetry ?? home)}
          <ButtonLink variant="secondary" href={`mailto:${ERROR_PAGE_CONTACT}`}>{t('actionContact')}</ButtonLink>
        </>
      );
      break;
    case 'unavailable':
      title = t('unavailableTitle');
      text = t('unavailableText', { t: formatCountdown(auto.left) });
      announce = t('unavailableText', { t: formatCountdown(10) });
      actions = primary(t('actionCheckNow'), auto.checkNow);
      break;
    case 'maintenance': {
      const time = until === undefined || until === null || Number.isNaN(until.getTime()) ? null : new Intl.DateTimeFormat(locale, { hour: '2-digit', minute: '2-digit' }).format(until);
      title = t('maintenanceTitle');
      text = time === null ? t('maintenanceTextNoTime') : t('maintenanceText', { time });
      actions = primary(t('actionCheckNow'), auto.checkNow);
      break;
    }
    case 'offline':
      title = t('offlineTitle');
      text = t('offlineText');
      actions = primary(t('actionRetry'), () => {
        setTried(true);
        if (navigator.onLine) retry();
      });
      break;
    case 'update':
      title = t('updateTitle');
      text = t('updateText');
      actions = primary(t('actionRefresh'), reload);
      break;
  }

  const other = locale === 'ru' ? 'en' : 'ru';
  return (
    <>
      <ErrorPage
        kind={pageKind}
        title={title}
        text={text}
        actions={actions}
        placement={where}
        headingLevel={level}
        {...(announce === undefined ? {} : { announce })}
        footStart={code === null ? null : t('errorCode', { code })}
        footEnd={<a href={`mailto:${ERROR_PAGE_CONTACT}`}>{ERROR_PAGE_CONTACT}</a>}
        topEnd={
          <button type="button" className="dze-lang" lang={other} onClick={() => { setLocale(other); }}>
            {t('otherLanguage')}
          </button>
        }
      />
      {kind === 'offline' && <p role="status" className="dz-sr-only">{tried && !online ? st('stillOffline') : ''}</p>}
    </>
  );
}

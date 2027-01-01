import { Button, ButtonLink } from '@dozor/ui/button';
import { ERROR_PAGE_CODE, ERROR_PAGE_CONTACT, ErrorPage, formatCountdown, parseRetryAfter, type ErrorPageKind } from '@dozor/ui/error-page';
import { useRouter, useRouterState } from '@tanstack/react-router';
import { useState, type ReactNode } from 'react';
// Internal paths, not app/public: public re-exports this component (see messages.ts).
import { ApiError, NetworkError, TimeoutError } from '../../app/api/errors';
import { useI18n } from '../../app/i18n/context';
import { safeNextPath } from '../../app/router/guards';
import { useServices } from '../../app/services';
import { useErrorTitle } from './errorTitle';
import { messages } from './messages';
import { isChunkLoadError } from './update';
import { useAutoRetry, useOnOnline, useWait } from './useCountdown';
import { useOnline } from './useOnline';
import './states.css';

/**
 * The error pages of Dozor itself (ERRORS.md, mockups ER1-ER8). `noCompany` is not an error page of the table: a signed-in account
 * without a company, shown in the same frame as "no access" but with its own words and no way out (it creates or joins one).
 */
export type ErrorKind = 'notFound' | 'forbidden' | 'noCompany' | 'signedOut' | 'gone' | 'rateLimited' | 'server' | 'unavailable' | 'maintenance' | 'offline' | 'update';

export interface ErrorScreenProps {
  kind: ErrorKind;
  /** notFound: the missing thing; `incident` has its own words and leads to the incidents ("К инцидентам"). */
  entity?: 'page' | 'incident';
  /** Where "На главную" (or "К инцидентам") leads; default the overview. */
  backTo?: string;
  /** The attempt of "Повторить" / "Проверить сейчас" and of the automatic checks (503, maintenance, offline). */
  onRetry?: () => void;
  /** Default 1 on a screen of its own, 2 inside the panel. */
  headingLevel?: 1 | 2 | 3;
  /** Default: `panel` inside the signed-in panel (the menu stays), `screen` anywhere else. */
  placement?: 'screen' | 'panel';
  /** `server`: the failure itself; a 429, a 502-504 or a lost network then gets its own page. Never shown. */
  error?: unknown;
  /** rateLimited: the seconds of Retry-After (default: read from `error`). */
  retryAfter?: number;
  /** maintenance: the planned end; without it the sentence has no time. */
  until?: Date | null;
  /** gone: a reset link offers "Запросить новую" that leads here instead of "Войти". */
  requestNewTo?: string;
}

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

/** The page a failure deserves: a 429 waits, a 502-504 checks by itself, no network waits for it, a missing chunk is a new version. */
export function kindOfError(error: unknown, online: boolean = typeof navigator === 'undefined' || navigator.onLine): ErrorKind {
  if (!online && (error instanceof NetworkError || error instanceof TimeoutError || isChunkLoadError(error))) return 'offline';
  if (isChunkLoadError(error)) return 'update';
  if (error instanceof ApiError) {
    if (error.status === 429) return 'rateLimited';
    if (error.status === 502 || error.status === 503 || error.status === 504) return 'unavailable';
  }
  if (error instanceof NetworkError || error instanceof TimeoutError) return 'unavailable';
  return 'server';
}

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

export function ErrorScreen(props: ErrorScreenProps) {
  const requested = props.kind === 'server' && props.error !== undefined ? kindOfError(props.error) : props.kind;
  // the kind decides the hooks a page needs: a page of another kind is another component (its countdown starts from zero)
  return <ErrorScreenOf key={requested} {...props} kind={requested} />;
}

function ErrorScreenOf({ kind, entity = 'page', backTo, onRetry, headingLevel, placement, error, retryAfter, until, requestNewTo }: ErrorScreenProps) {
  const t = messages.useT();
  const { locale, setLocale } = useI18n();
  const router = useRouter();
  const online = useOnline();
  const inShell = useInShell();
  const signInHref = useSignInHref();
  const [tried, setTried] = useState(false);
  const where = placement ?? (inShell ? 'panel' : 'screen');
  const level = headingLevel ?? (where === 'panel' ? 2 : 1);
  const incident = kind === 'notFound' && entity === 'incident';
  useErrorTitle(level <= 2 ? (incident ? 'tabIncidentNotFound' : TAB_TITLE[kind]) : null);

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
  const auto = useAutoRetry(() => { if (navigator.onLine) retry(); }, kind === 'unavailable' || kind === 'maintenance');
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
      title = t('noCompanyTitle');
      text = t('noCompanyText');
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
      {kind === 'offline' && <p role="status" className="dz-sr-only">{tried && !online ? t('stillOffline') : ''}</p>}
    </>
  );
}

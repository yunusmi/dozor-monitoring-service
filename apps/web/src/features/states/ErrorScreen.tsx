import { lazy, Suspense, type ReactNode } from 'react';
// Internal paths, not app/public: public re-exports this component (see messages.ts).
import { ApiError, NetworkError, TimeoutError } from '../../app/api/errors';
import { Boundary } from '../../app/Boundary';
import { isChunkLoadError } from './update';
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

const loadView = () => import('./ErrorScreenView');
const View = lazy(loadView);

/**
 * Loads the body of the error pages ahead of need (main.tsx calls it once the panel is up): the update page must show when the files of
 * the release are gone, and the offline page when the network is.
 */
export function preloadErrorScreen(): void {
  void loadView().catch(() => undefined);
}

const Crash = lazy(() => loadView().then((m) => ({ default: m.CrashScreen })));

/**
 * The 500 page of the whole window for App.tsx, when the router itself failed: the same chunk as the other pages (already preloaded).
 * `fallback` is shown only if even that chunk cannot be had (the files of the release are gone and the network with them).
 */
export function CrashScreen({ fallback }: { fallback: ReactNode }) {
  return (
    <Boundary fallback={fallback}>
      <Suspense fallback={null}>
        <Crash />
      </Suspense>
    </Boundary>
  );
}

export function ErrorScreen(props: ErrorScreenProps) {
  const requested = props.kind === 'server' && props.error !== undefined ? kindOfError(props.error) : props.kind;
  // the kind decides the hooks a page needs: a page of another kind is another component (its countdown starts from zero).
  // No loader before an error page (ERRORS.md): nothing is shown for the moment the body may still be loading.
  return (
    <Suspense fallback={null}>
      <View key={requested} {...props} kind={requested} />
    </Suspense>
  );
}

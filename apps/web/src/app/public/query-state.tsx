// The loading and error state of a list and the outcome of an action, one copy for the features (agents, heartbeat, dependency graph;
// moved from features/agents/shared.tsx by T-167). They take their texts as props, so each feature keeps its own messages.
import { Banner } from '@dozor/ui/banner';
import { Button } from '@dozor/ui/button';
import { WarningCircle } from '@phosphor-icons/react/dist/ssr/WarningCircle';
import type { UseQueryResult } from '@tanstack/react-query';
import type { ReactNode } from 'react';
import { ErrorScreen } from '../../features/states/ErrorScreen';
import { isApiError } from '../api/errors';

/** The answer was lost or unreadable: the action may have happened. */
export function mayHaveBeenApplied(error: unknown): boolean {
  return isApiError(error) && (error.mayHaveBeenApplied || error.code === 'invalid_response');
}

export interface QueryTexts {
  readonly loading: string;
  readonly errorTitle: string;
  readonly errorText: string;
  readonly retry: string;
}

/** The texts of a list's loading and error from the common keys of a feature (loading, loadErrorTitle, loadErrorText, retry). */
export function listQueryTexts(t: (key: 'loading' | 'loadErrorTitle' | 'loadErrorText' | 'retry') => string): QueryTexts {
  return { loading: t('loading'), errorTitle: t('loadErrorTitle'), errorText: t('loadErrorText'), retry: t('retry') };
}

/** Loading and error of a list, with a retry. The loaded state is the caller's. */
export function QueryState({ query, texts, children }: { query: UseQueryResult<unknown>; texts: QueryTexts; children: ReactNode }) {
  if (query.isPending) return <p role="status" aria-busy="true" className="dz-text-muted" style={{ margin: 0, fontSize: 13 }}>{texts.loading}</p>;
  if (query.isError && isApiError(query.error) && (query.error.status === 403 || query.error.code === 'forbidden')) return <ErrorScreen kind="forbidden" headingLevel={2} />;
  if (query.isError) {
    return (
      <Banner
        tone="problem"
        announce="assertive"
        icon={<WarningCircle size={18} />}
        title={texts.errorTitle}
        action={<Button variant="secondary" loading={query.isFetching} onClick={() => { void query.refetch(); }}>{texts.retry}</Button>}
      >
        {texts.errorText}
      </Banner>
    );
  }
  return <>{children}</>;
}

export interface ActionTexts {
  readonly failed: string;
  readonly forbidden: string;
  /** What to say when the outcome is unknown. */
  readonly maybe: string;
}

/** The outcome of an action: a 403 says so, an unknown outcome says "may already be done", anything else is a plain failure. */
export function ActionError({ error, texts, className }: { error: unknown; texts: ActionTexts; className?: string }) {
  if (error === null || error === undefined) return null;
  const text = mayHaveBeenApplied(error) ? texts.maybe : isApiError(error, 'forbidden') ? texts.forbidden : texts.failed;
  return <Banner tone="problem" announce="assertive" icon={<WarningCircle size={18} />} title={text} {...(className === undefined ? {} : { className })} />;
}

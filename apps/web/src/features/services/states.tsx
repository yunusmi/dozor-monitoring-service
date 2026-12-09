import { Banner } from '@dozor/ui/banner';
import { Button } from '@dozor/ui/button';
import { Warning } from '@phosphor-icons/react/dist/ssr/Warning';
import { ErrorScreen } from '../../app/public';
import { messages } from './messages';
import { isForbidden } from './useServices';

/** What a tab needs of a query (a plain or an infinite one). */
export interface TabQuery {
  readonly isError: boolean;
  readonly error: unknown;
  readonly isPending: boolean;
  refetch(): Promise<unknown>;
}

/** The loading and error states of a tab: a quiet line, a forbidden screen, or a banner with a retry. `null`: the data is there. */
export function TabState({ query, loading, errorTitle }: { query: TabQuery; loading: 'endpointsLoading' | 'sslLoading' | 'historyLoading'; errorTitle: 'tabErrorTitle' }) {
  const t = messages.useT();
  if (query.isError && isForbidden(query.error)) return <ErrorScreen kind="forbidden" headingLevel={3} />;
  if (query.isError) {
    return (
      <Banner tone="notice" icon={<Warning size={20} />} title={t(errorTitle)} announce="assertive" action={<Button variant="ghost" onClick={() => { void query.refetch(); }}>{t('retry')}</Button>}>
        {t('errorText')}
      </Banner>
    );
  }
  if (query.isPending) return <p className="svc-quiet" role="status" aria-busy="true">{t(loading)}</p>;
  return null;
}

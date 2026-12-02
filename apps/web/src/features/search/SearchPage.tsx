import { useNavigate } from '@tanstack/react-router';
import { useMemo } from 'react';
import { useApi } from '../../app/public';
import { SearchBox } from './SearchBox';
import { messages } from './messages';
import { createHttpSearchSource, type SearchSource } from './source';

/** Does the router's own history hold an earlier entry? (A deep link opened in a new tab has none: "back" would leave the app.) */
function hasInAppHistory(): boolean {
  const state: unknown = window.history.state;
  if (typeof state !== 'object' || state === null || !('__TSR_index' in state)) return false;
  const index = state.__TSR_index;
  return typeof index === 'number' && index > 0;
}

function leave(navigate: ReturnType<typeof useNavigate>): void {
  if (hasInAppHistory()) window.history.back();
  else void navigate({ to: '/' });
}

/** The screen for `/search` (the palette of the app has no place for entities yet). `source` is the explicit parameter of the API. */
export function SearchView({ source }: { source: SearchSource }) {
  const t = messages.useT();
  const navigate = useNavigate();
  return (
    <div className="search-page">
      <h1 className="search-heading">{t('title')}</h1>
      <SearchBox source={source} autoFocus onEscape={() => { leave(navigate); }} />
    </div>
  );
}

export default function SearchPage() {
  const api = useApi();
  const source = useMemo(() => createHttpSearchSource(api), [api]);
  return <SearchView source={source} />;
}

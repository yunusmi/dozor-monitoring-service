import { useMemo } from 'react';
import { useApi } from '../../app/public';
import { SearchBox } from './SearchBox';
import { messages } from './messages';
import { createHttpSearchSource, type SearchSource } from './source';

/** The screen for `/search` (the palette of the app has no place for entities yet). `source` is the explicit parameter of the API. */
export function SearchView({ source }: { source: SearchSource }) {
  const t = messages.useT();
  return (
    <div className="search-page">
      <h1 className="search-heading">{t('title')}</h1>
      <SearchBox source={source} autoFocus onEscape={() => { window.history.back(); }} />
    </div>
  );
}

export default function SearchPage() {
  const api = useApi();
  const source = useMemo(() => createHttpSearchSource(api), [api]);
  return <SearchView source={source} />;
}

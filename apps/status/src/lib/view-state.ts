// Language and theme of a visit live in the URL (`?lang=en`, `?theme=light`), so they work without JavaScript and without cookies,
// and the CDN can cache every variant by its URL. Russian and dark are the defaults (no parameter). Every internal link and form
// action is built with `href()` so the choice survives navigation.
import { DEFAULT_LOCALE, type Locale } from '../i18n';

export type Theme = 'dark' | 'light';

export interface ViewState {
  readonly locale: Locale;
  readonly theme: Theme;
}

export function viewStateOf(url: URL): ViewState {
  return {
    locale: url.searchParams.get('lang') === 'en' ? 'en' : DEFAULT_LOCALE,
    theme: url.searchParams.get('theme') === 'light' ? 'light' : 'dark',
  };
}

/** An internal link: `path` (starting with "/") plus the non-default view parameters and `extra` query parameters. */
export function href(path: string, view: ViewState, extra: Readonly<Record<string, string>> = {}): string {
  if (!path.startsWith('/')) throw new Error(`href expects a path starting with "/", got "${path}"`);
  const query = new URLSearchParams(extra);
  if (view.locale !== DEFAULT_LOCALE) query.set('lang', view.locale);
  if (view.theme !== 'dark') query.set('theme', view.theme);
  const search = query.toString();
  return search === '' ? path : `${path}?${search}`;
}

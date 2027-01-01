// Error pages (ERRORS.md): the component, its picture, the words of both languages and the arithmetic of the countdowns.
// No router and no fetch: the web panel wraps it with its own actions, T-540 renders the static pages of the web server from it.
export { ErrorArt } from './ErrorArt';
export { ErrorPage } from './ErrorPage';
export type { ErrorPageProps } from './ErrorPage';
export {
  DEFAULT_RETRY_AFTER_SECONDS,
  ERROR_PAGE_CODE,
  ERROR_PAGE_KINDS,
  ERROR_PAGE_TONE,
  MAX_RETRY_AFTER_SECONDS,
  RETRY_FAST_ATTEMPTS,
  RETRY_FAST_SECONDS,
  RETRY_SLOW_SECONDS,
  fill,
  formatCountdown,
  parseRetryAfter,
  retryDelaySeconds,
} from './model';
export type { ErrorPageKind, ErrorPageTone } from './model';
export { ERROR_PAGE_CONTACT, ERROR_PAGE_TEXTS } from './texts';
export type { ErrorPageTextKey } from './texts';
export { ERROR_PAGE_TAB_TEXTS } from './tab-texts';
export type { ErrorPageTabKey } from './tab-texts';

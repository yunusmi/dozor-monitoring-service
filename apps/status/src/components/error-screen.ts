// The error pages of the status page (T-540; design_handoffs/design_handoff_dozor/ERRORS.md, mockup ER5): which 404 a request gets,
// and the words, all from the table of packages/ui/src/error-page/texts.ts (the same words as the panel and the web server).
import { ERROR_PAGE_TEXTS } from '../../../../packages/ui/src/error-page/texts';
import type { Locale } from '../i18n';
import { getDomainPage, ownHosts, routeOfHost } from '../lib/api';
import { DOZOR_SITE_URL } from '../lib/config';
import { href, type ViewState } from '../lib/view-state';
import { visitorAddressOf } from '../lib/visitor';

/** Read once at start, like the middleware does. */
const OWN_HOSTS = ownHosts();

export type ErrorTexts = (typeof ERROR_PAGE_TEXTS)[Locale];

export function errorTexts(locale: Locale): ErrorTexts {
  return ERROR_PAGE_TEXTS[locale];
}

/**
 * The two 404s of ERRORS.md: `status`, a status address that is nobody's ("Такой статус-страницы нет", the way out "Что такое Dozor"),
 * and `path`, an unknown path on a customer's verified domain (the plain 404 text, the way out "К статусу сервисов" = `/` of that
 * domain).
 */
export type NotFoundVariant = 'status' | 'path';

interface RequestContext {
  readonly request: Request;
  readonly clientAddress: string;
}

/**
 * Which 404 the 404 route shows. The middleware sends both an unknown host and an unknown path of a verified domain there; the domain
 * answer it just read is in the read cache of lib/api.ts, so asking again costs no API request.
 */
export async function notFoundVariant(context: RequestContext): Promise<NotFoundVariant> {
  const route = routeOfHost(context.request.headers.get('host'), OWN_HOSTS);
  if (route.kind !== 'custom') return 'status';
  const found = await getDomainPage(route.host, visitorAddressOf(context));
  return found.ok ? 'path' : 'status';
}

export interface ErrorAction {
  readonly href: string;
  readonly label: string;
}

/** The way out of a 404: the Dozor site in the visitor's language, or the status of the customer's domain. */
export function notFoundAction(variant: NotFoundVariant, view: ViewState): ErrorAction {
  const texts = errorTexts(view.locale);
  if (variant === 'path') return { href: href('/', view), label: texts.actionServiceStatus };
  return { href: view.locale === 'en' ? `${DOZOR_SITE_URL}/en/` : DOZOR_SITE_URL, label: texts.actionWhatIsDozor };
}

/** Title, text and tab title of a 404 variant. */
export function notFoundWords(variant: NotFoundVariant, locale: Locale): { title: string; text: string; tab: string } {
  const texts = errorTexts(locale);
  return variant === 'status'
    ? { title: texts.notFoundStatusTitle, text: texts.notFoundStatusText, tab: texts.tabNotFound }
    : { title: texts.notFoundTitle, text: texts.notFoundText, tab: texts.tabNotFound };
}

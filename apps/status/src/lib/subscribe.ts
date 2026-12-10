// Q1 subscription flow without JavaScript: plain forms posted to this server, which calls the public API.
//  1. /<slug>/subscribe (GET) shows the form; POST checks it and asks the API for a double opt-in mail, then redirects (303) to
//     ?sent=1 so a reload does not post again.
//  2. The mail links to /<slug>/subscription?confirm=<token> or ?unsubscribe=<token> (STATUS_PUBLIC_URL of the API, T-090).
//     A GET only shows a button: mail scanners that open links must neither confirm nor unsubscribe. The button POSTs the token.
import type { MessageKey } from '../i18n';
import type { ApiFailure } from './api';

/** The e-mail mask of the handoff (README "Формы и валидация"); the API checks deliverability itself. */
export const EMAIL_MASK = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
export const EMAIL_MAX_LENGTH = 254;
/** LinkTokenBody of the API (descriptors.ts): text(300, 1). */
export const TOKEN_MAX_LENGTH = 300;

export interface SubscribeForm {
  readonly email: string;
  readonly componentIds: readonly string[];
}

export interface FormCheck {
  readonly form: SubscribeForm;
  readonly error: MessageKey | null;
  /** HTTP status of the re-rendered form when `error` is set. */
  readonly status: number;
}

const field = (data: FormData, name: string): string => {
  const value = data.get(name);
  return typeof value === 'string' ? value : '';
};

/** `component_ids` of the contract: at most 100 uuids. */
export const MAX_COMPONENT_IDS = 100;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/**
 * Reads the posted form. `known` is the component ids of the page, or null when the list could not be read: then the posted ids that
 * look like uuids (at most 100) are sent as they are and the API checks them; with none posted the form cannot be sent (503), because
 * an empty list is never sent in place of a choice. With a known list, unknown ids are dropped and a page with components needs at
 * least one chosen; a page without components sends an empty list.
 */
export function readSubscribeForm(data: FormData, known: readonly string[] | null): FormCheck {
  const email = field(data, 'email').trim();
  const chosen = [...new Set(data.getAll('component').filter((value): value is string => typeof value === 'string' && UUID.test(value)).map((id) => id.toLowerCase()))];
  const componentIds = known === null ? chosen.slice(0, MAX_COMPONENT_IDS) : known.filter((id) => chosen.includes(id.toLowerCase()));
  const form = { email, componentIds };
  if (email === '') return { form, error: 'subscribe.error.emailRequired', status: 400 };
  if (email.length > EMAIL_MAX_LENGTH || !EMAIL_MASK.test(email)) return { form, error: 'subscribe.error.emailInvalid', status: 400 };
  if (known === null && componentIds.length === 0) return { form, error: 'subscribe.error.componentsUnavailable', status: 503 };
  if (known !== null && known.length > 0 && componentIds.length === 0) return { form, error: 'subscribe.error.componentsRequired', status: 400 };
  return { form, error: null, status: 200 };
}

/** What the visitor reads when the API refuses a subscription, and the HTTP status of the re-rendered form. */
export function subscribeFailure(failure: ApiFailure): { key: MessageKey; status: number } | 'not_found' {
  if (failure.status === 404) return 'not_found';
  switch (failure.code) {
    case 'validation_failed':
      return failure.field === 'body.component_ids'
        ? { key: 'subscribe.error.componentsChanged', status: 400 }
        : { key: 'subscribe.error.emailInvalid', status: 400 };
    case 'rate_limited':
      return { key: 'subscribe.error.rateLimited', status: 429 };
    case 'unavailable':
      return { key: 'subscribe.error.unavailable', status: 503 };
    case 'unsupported':
      return { key: 'subscribe.error.unsupported', status: 422 };
    // T-274: a full page refuses every address alike (the API's subscriber cap); the same words for everybody.
    case 'limit_reached':
      return { key: 'subscribe.error.full', status: 409 };
    default:
      return { key: 'subscribe.error.generic', status: failure.status === 429 ? 429 : 502 };
  }
}

export type LinkAction = 'confirm' | 'unsubscribe';
export type LinkRequest = { readonly action: LinkAction; readonly token: string } | 'broken';

function tokenOk(token: string): boolean {
  return token !== '' && token.length <= TOKEN_MAX_LENGTH && !/\s/.test(token);
}

/** The link of a mail (GET): exactly one of `confirm` / `unsubscribe` with a plausible token. */
export function linkRequestOf(url: URL): LinkRequest {
  const confirm = url.searchParams.get('confirm');
  const unsubscribe = url.searchParams.get('unsubscribe');
  if ((confirm === null) === (unsubscribe === null)) return 'broken';
  const action: LinkAction = confirm === null ? 'unsubscribe' : 'confirm';
  const token = confirm ?? unsubscribe ?? '';
  return tokenOk(token) ? { action, token } : 'broken';
}

/** The button of the subscription page (POST): the action and the token come from the form. */
export function linkRequestOfForm(data: FormData): LinkRequest {
  const action = field(data, 'action');
  const token = field(data, 'token');
  if (action !== 'confirm' && action !== 'unsubscribe') return 'broken';
  return tokenOk(token) ? { action, token } : 'broken';
}

export type LinkOutcome = 'confirmed' | 'unsubscribed' | 'invalid' | 'expired' | 'not_found' | 'rate_limited' | 'error';

export function linkOutcome(action: LinkAction, failure: ApiFailure | null): LinkOutcome {
  if (failure === null) return action === 'confirm' ? 'confirmed' : 'unsubscribed';
  if (failure.code === 'token_expired') return 'expired';
  if (failure.code === 'token_invalid') return 'invalid';
  if (failure.status === 404) return 'not_found';
  if (failure.status === 429) return 'rate_limited';
  return 'error';
}

/** HTTP status of the subscription page for an outcome. */
export const OUTCOME_STATUS: Record<LinkOutcome, number> = {
  confirmed: 200,
  unsubscribed: 200,
  invalid: 400,
  expired: 410,
  not_found: 404,
  rate_limited: 429,
  error: 502,
};

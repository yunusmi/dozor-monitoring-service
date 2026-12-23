// G3 channel dialog: the draft of a channel, its field errors and the bodies of POST /channels and PATCH /channels/{id}; the reasons of
// a failed channel test and of a refused deletion in our words (shared by the settings and step 4 of the onboarding).
// Pure functions; the dialog (ChannelDialog.tsx) renders them. Secrets are references by name (`{secret: name}`), never values.
import { NOTIFY_EVENTS } from '@dozor/core/notify';
import type { messages } from './messages';
import {
  channelNameIsValid,
  chatIdIsValid,
  createChannelBodyIsValid,
  emailIsValid,
  MAX_EMAIL_ADDRESSES,
  secretNameIsValid,
  updateChannelBodyIsValid,
  webhookUrlIsValid,
} from './contract';
import type { ChannelConfigBody, ChannelCreateBody, ChannelPatchBody, ChannelView } from './source';

export type ChannelType = 'telegram' | 'email' | 'webhook' | 'push';
export const CHANNEL_TYPES: readonly ChannelType[] = ['telegram', 'email', 'webhook', 'push'];

export const isChannelType = (v: string): v is ChannelType => (CHANNEL_TYPES as readonly string[]).includes(v);

/** Bounds of the inputs (the contract's, so typing past them is refused by the field, not only by the server). */
export const NAME_MAX = 120;
export const CHAT_ID_MAX = 64;
export const TOPIC_ID_MAX = 2_147_483_647;
export const SECRET_NAME_MAX = 100;
export const URL_MAX = 2048;
/** The address field: the contract's count of addresses at their longest (254) plus a separator each. */
export const ADDRESSES_MAX = MAX_EMAIL_ADDRESSES * 255;

export interface ChannelDraft {
  readonly type: ChannelType;
  readonly name: string;
  readonly enabled: boolean;
  // telegram
  readonly chatId: string;
  readonly topicId: string;
  /** Name of a secret with the company's own bot token; empty = the shared Dozor bot. */
  readonly botToken: string;
  // email: the addresses as typed (comma, semicolon, space or new line between them)
  readonly addresses: string;
  // webhook
  /** Never filled from the server: a stored URL may carry a token. In an edit, empty = keep the stored URL (and so the config). */
  readonly url: string;
  readonly hmacSecret: string;
}

export type DraftField = 'name' | 'chatId' | 'topicId' | 'botToken' | 'addresses' | 'url' | 'hmacSecret';
export type FieldProblem =
  | { readonly kind: 'required' }
  | { readonly kind: 'tooLong'; readonly max: number }
  | { readonly kind: 'invalid' }
  | { readonly kind: 'topic' }
  | { readonly kind: 'secretName' }
  | { readonly kind: 'url' }
  /** An edit that changes the webhook config needs the URL again (the stored one is never read back). */
  | { readonly kind: 'urlAgain' }
  | { readonly kind: 'tooMany'; readonly max: number }
  | { readonly kind: 'badAddress'; readonly address: string }
  | { readonly kind: 'duplicate'; readonly address: string };
export type DraftProblems = Partial<Record<DraftField, FieldProblem>>;

export function emptyDraft(type: ChannelType): ChannelDraft {
  return { type, name: '', enabled: true, chatId: '', topicId: '', botToken: '', addresses: '', url: '', hmacSecret: '' };
}

/** The draft an edit starts from. A channel of a type this client does not know is not edited (null). */
export function draftOf(channel: ChannelView): ChannelDraft | null {
  const c = channel.config;
  if (c.type === 'unknown' || !isChannelType(channel.type)) return null;
  const base = { ...emptyDraft(c.type), name: channel.name, enabled: channel.enabled };
  if (c.type === 'telegram') return { ...base, chatId: c.chatId, topicId: c.topicId === null ? '' : String(c.topicId), botToken: c.botToken ?? '' };
  if (c.type === 'email') return { ...base, addresses: c.addresses.join(', ') };
  if (c.type === 'webhook') return { ...base, hmacSecret: c.hmacSecret ?? '' };
  return base;
}

/** The addresses of the field: split on commas, semicolons and white space; empty pieces dropped. Order kept. */
export function splitAddresses(raw: string): string[] {
  return raw.split(/[\s,;]+/).filter((a) => a !== '');
}

/** The topic id: plain decimal digits, 1..2^31-1; '' = none. undefined = not a valid topic. */
export function parseTopic(raw: string): number | null | undefined {
  const v = raw.trim();
  if (v === '') return null;
  if (!/^\d{1,10}$/.test(v)) return undefined;
  const n = Number(v);
  return n >= 1 && n <= TOPIC_ID_MAX ? n : undefined;
}

function textProblem(value: string, max: number, valid: (v: string) => boolean): FieldProblem | undefined {
  const v = value.trim();
  if (v === '') return { kind: 'required' };
  if (v.length > max) return { kind: 'tooLong', max };
  return valid(v) ? undefined : { kind: 'invalid' };
}

function secretProblem(value: string): FieldProblem | undefined {
  const v = value.trim();
  if (v === '') return undefined;
  if (v.length > SECRET_NAME_MAX) return { kind: 'tooLong', max: SECRET_NAME_MAX };
  return secretNameIsValid(v) ? undefined : { kind: 'secretName' };
}

function addressesProblem(raw: string): FieldProblem | undefined {
  const list = splitAddresses(raw);
  if (list.length === 0) return { kind: 'required' };
  if (list.length > MAX_EMAIL_ADDRESSES) return { kind: 'tooMany', max: MAX_EMAIL_ADDRESSES };
  const seen = new Set<string>();
  for (const a of list) {
    if (!emailIsValid(a)) return { kind: 'badAddress', address: a };
    const k = a.toLowerCase();
    if (seen.has(k)) return { kind: 'duplicate', address: a };
    seen.add(k);
  }
  return undefined;
}

/** Was the config of `original` changed by the draft? (An edit sends `config` only then; when sent it replaces the whole config.) */
export function configChanged(draft: ChannelDraft, original: ChannelView): boolean {
  const c = original.config;
  if (draft.type === 'telegram' && c.type === 'telegram') {
    return draft.chatId.trim() !== c.chatId || parseTopic(draft.topicId) !== c.topicId || (draft.botToken.trim() === '' ? null : draft.botToken.trim()) !== c.botToken;
  }
  if (draft.type === 'email' && c.type === 'email') {
    const next = splitAddresses(draft.addresses);
    return next.length !== c.addresses.length || next.some((a, i) => a !== c.addresses[i]);
  }
  if (draft.type === 'webhook' && c.type === 'webhook') return draft.url.trim() !== '' || (draft.hmacSecret.trim() === '' ? null : draft.hmacSecret.trim()) !== c.hmacSecret;
  return false;
}

/** Field problems of the draft. `original` = the channel being edited (absent: a new channel). */
export function draftProblems(draft: ChannelDraft, original?: ChannelView): DraftProblems {
  const out: DraftProblems = {};
  const set = (field: DraftField, p: FieldProblem | undefined): void => { if (p !== undefined) out[field] = p; };
  set('name', textProblem(draft.name, NAME_MAX, channelNameIsValid));
  if (draft.type === 'telegram') {
    set('chatId', textProblem(draft.chatId, CHAT_ID_MAX, chatIdIsValid));
    if (parseTopic(draft.topicId) === undefined) set('topicId', { kind: 'topic' });
    set('botToken', secretProblem(draft.botToken));
  } else if (draft.type === 'email') {
    set('addresses', addressesProblem(draft.addresses));
  } else if (draft.type === 'webhook') {
    const url = draft.url.trim();
    if (url === '') {
      if (original === undefined) set('url', { kind: 'required' });
      else if (configChanged(draft, original)) set('url', { kind: 'urlAgain' });
    } else if (url.length > URL_MAX) set('url', { kind: 'tooLong', max: URL_MAX });
    else if (!webhookUrlIsValid(url)) set('url', { kind: 'url' });
    set('hmacSecret', secretProblem(draft.hmacSecret));
  }
  return out;
}

export const hasProblems = (p: DraftProblems): boolean => Object.keys(p).length > 0;

function configBody(draft: ChannelDraft): ChannelConfigBody {
  if (draft.type === 'telegram') {
    const topic = parseTopic(draft.topicId);
    const token = draft.botToken.trim();
    return {
      chat_id: draft.chatId.trim(),
      ...(typeof topic === 'number' ? { topic_id: topic } : {}),
      ...(token === '' ? {} : { bot_token: { secret: token } }),
    };
  }
  if (draft.type === 'email') return { addresses: splitAddresses(draft.addresses) };
  if (draft.type === 'webhook') {
    const secret = draft.hmacSecret.trim();
    return { url: draft.url.trim(), ...(secret === '' ? {} : { hmac_secret: { secret } }) };
  }
  return {};
}

/** The body of POST /channels; null while the draft has problems or the contract would refuse it. */
export function createBody(draft: ChannelDraft): ChannelCreateBody | null {
  if (hasProblems(draftProblems(draft))) return null;
  const body: ChannelCreateBody = { type: draft.type, name: draft.name.trim(), enabled: draft.enabled, config: configBody(draft) };
  return createChannelBodyIsValid(body) ? body : null;
}

export type PatchResult =
  | { readonly kind: 'unchanged' }
  | { readonly kind: 'invalid' }
  | { readonly kind: 'body'; readonly body: ChannelPatchBody };

/** The body of PATCH /channels/{id}: only what changed; the config whole, and only when it changed. */
export function patchBody(draft: ChannelDraft, original: ChannelView): PatchResult {
  if (draft.type !== original.type || hasProblems(draftProblems(draft, original))) return { kind: 'invalid' };
  const name = draft.name.trim();
  const body: { type: ChannelType; name?: string; enabled?: boolean; config?: ChannelConfigBody } = { type: draft.type };
  if (name !== original.name) body.name = name;
  if (draft.enabled !== original.enabled) body.enabled = draft.enabled;
  if (configChanged(draft, original)) body.config = configBody(draft);
  if (body.name === undefined && body.enabled === undefined && body.config === undefined) return { kind: 'unchanged' };
  return updateChannelBodyIsValid(body) ? { kind: 'body', body } : { kind: 'invalid' };
}

/** The field of the dialog a server refusal names (`ApiError.field`, e.g. `body.config.bot_token.secret`); null when none fits. */
export function fieldOfServerPath(path: string | undefined): DraftField | null {
  if (path === undefined) return null;
  const p = path.replace(/^body\./, '');
  if (p === 'name') return 'name';
  if (p.startsWith('config.chat_id')) return 'chatId';
  if (p.startsWith('config.topic_id')) return 'topicId';
  if (p.startsWith('config.bot_token')) return 'botToken';
  if (p.startsWith('config.addresses')) return 'addresses';
  if (p.startsWith('config.url')) return 'url';
  if (p.startsWith('config.hmac_secret')) return 'hmacSecret';
  return null;
}

type T = ReturnType<typeof messages.useT>;

/**
 * The fixed sentences of a failed channel test (API alerting/channel-test.ts TEST_ERRORS, channels-test-all.ts TEST_ALL_FAILED); they
 * live in the API, not in @dozor/contracts, so no test can compare this table with them. The answer carries no code, so the exact
 * sentence is the stable key; each has its own text in both locales. A sentence this table does not know (a newer server) gets one
 * generic text: the server's English is never shown inside the Russian screen. The refusal of a webhook address is not here: it names
 * the ports the server allows, see refusalText.
 */
const TEST_ERROR_CODES: ReadonlyMap<string, TestErrorCode> = new Map<string, TestErrorCode>([
  ['the webhook did not answer', 'unreachable'],
  ['the webhook answered with a status other than 2xx', 'status'],
  ['a test of this channel type is not available yet', 'unsupported'],
  ['the shared Dozor bot sends no test message: the chat of the channel is confirmed and its alerts go there', 'sharedBot'],
  ['the chat of the channel is not confirmed: post the confirmation code of the channel in the chat', 'chatUnconfirmed'],
  ['the test took too long', 'timedOut'],
  ['the secret of the channel cannot be used', 'secret'],
  ['Telegram refused the bot token of the channel: check the token in its secret', 'botRefused'],
  ['Telegram could not be reached to register the webhook of the bot', 'botUnreachable'],
  ['the chat of the channel is not a Telegram chat id or @username', 'chatMalformed'],
  ['Telegram refused the message: check the chat id and that the bot is in the chat', 'chatRefused'],
  ['Telegram asked to wait before the next message: try again later', 'telegramBusy'],
  ['Telegram could not be reached to send the test message', 'telegramUnreachable'],
  ['mail is not configured on this server', 'mailOff'],
  ['a test goes only to addresses that are the verified sign-in email of a member of the company: this channel has none', 'emailNoMember'],
  ['the test went only to the addresses that are the verified sign-in email of a member; the other addresses got none', 'emailSomeSkipped'],
  ['a test of this channel was sent a moment ago: wait a minute before the next one', 'cooldown'],
  ['the mail server did not accept the test', 'mailFailed'],
  ['other test letters are being sent right now: try again later', 'mailBusy'],
  // the test of every channel: a test that threw on the server (channels-test-all.ts TEST_ALL_FAILED)
  ['the test could not be run', 'notRun'],
  ['a push test goes to your own phones: sign in to the Dozor app on a phone first', 'pushNoDevice'],
]);

type TestErrorCode =
  | 'unreachable' | 'status' | 'unsupported' | 'sharedBot' | 'chatUnconfirmed' | 'timedOut' | 'secret' | 'botRefused'
  | 'botUnreachable' | 'chatMalformed' | 'chatRefused' | 'telegramBusy' | 'telegramUnreachable' | 'mailOff' | 'emailNoMember'
  | 'emailSomeSkipped' | 'cooldown' | 'mailFailed' | 'mailBusy' | 'notRun' | 'pushNoDevice';

/**
 * The refusal of a webhook address (API alerting/webhook-ports.ts webhookRefusal, T-450) is one frame around the ports the server
 * allows: nothing (any port, the default), "on port 443" (one port; the sentence before T-450), "on ports 443, 8000-8100", or "on the
 * allowed ports" when the list is too long to name.
 */
const REFUSAL_HEAD = 'the address of the webhook is not allowed for a test (https ';
const REFUSAL_TAIL = 'to a public address only)';
/** One named port, or a list of single ports and ranges with ", " between them; at most this long (the API names up to 120 characters). */
const NAMED_PORT = /^on port (\d{1,5}) $/;
const NAMED_PORTS = /^on ports (\d{1,5}(?:-\d{1,5})?(?:, \d{1,5}(?:-\d{1,5})?)*) $/;
const MAX_NAMED_PORTS = 200;

/** Every number of a port list is a port (1..65535) and every range goes up: otherwise the list is not shown. */
function portsAreSane(list: string): boolean {
  return list.split(', ').every((item) => {
    const [from, to] = item.split('-').map(Number);
    const last = to ?? from;
    return from !== undefined && last !== undefined && from >= 1 && last <= 65_535 && from <= last;
  });
}

/** The refusal of a webhook address in our words; null when `error` is not that refusal. */
function refusalText(t: T, error: string): string | null {
  if (error.length < REFUSAL_HEAD.length + REFUSAL_TAIL.length || !error.startsWith(REFUSAL_HEAD) || !error.endsWith(REFUSAL_TAIL)) return null;
  const where = error.slice(REFUSAL_HEAD.length, error.length - REFUSAL_TAIL.length);
  if (where === '') return t('testErr_refused');
  if (where.length <= MAX_NAMED_PORTS) {
    const port = NAMED_PORT.exec(where)?.[1];
    if (port !== undefined && portsAreSane(port)) return t('testErr_refusedPort', { port });
    const ports = NAMED_PORTS.exec(where)?.[1];
    if (ports !== undefined && portsAreSane(ports)) return t('testErr_refusedPorts', { ports });
  }
  // "on the allowed ports", or ports this version cannot read: still the refusal, without naming them
  return t('testErr_refusedAllowedPorts');
}

/** Why a channel test failed, in our words; '' when the server named no reason. */
export function testErrorText(t: T, error: string | null): string {
  if (error === null || error.trim() === '') return '';
  const text = error.trim();
  const refusal = refusalText(t, text);
  if (refusal !== null) return refusal;
  const code = TEST_ERROR_CODES.get(text);
  return code === undefined ? t('testErrOther') : t(`testErr_${code}`);
}

/**
 * Why the server refused to delete a channel (409; API alerting/channels-store.ts policiesRefusal, routesRefusal). Like the test reasons
 * the answer has no code, so the sentence is read by its fixed frame; the policy names inside it are stored labels (data, shown as
 * such) and the events must all be ones this client knows. A sentence it cannot read still gives the kind by the answer's `field`, only
 * without the names; neither: 'other'.
 */
export type DeleteRefusal =
  | { readonly kind: 'policies'; /** `"A", "B"` as the server quoted them; '' when not readable. */ readonly names: string; readonly more: number }
  | { readonly kind: 'routes'; /** Known events only; empty when not readable. */ readonly events: readonly NotifyEvent[] }
  | { readonly kind: 'other' };

type NotifyEvent = (typeof NOTIFY_EVENTS)[number];
const isNotifyEvent = (v: string): v is NotifyEvent => (NOTIFY_EVENTS as readonly string[]).includes(v);

const POLICIES_HEAD = 'escalation policies send to this channel: ';
const POLICIES_TAIL = '; remove it from their steps first';
const ROUTES_HEAD = 'the routing sends these events to this channel: ';
const ROUTES_TAIL = '; change the routing first';
/** Longer sentences are not read (a few policy names fit many times over). */
const MAX_REFUSAL = 2000;

const between = (text: string, head: string, tail: string): string | null =>
  text.length > head.length + tail.length && text.startsWith(head) && text.endsWith(tail) ? text.slice(head.length, text.length - tail.length) : null;

export function deleteRefusalOf(message: string, field: string | undefined): DeleteRefusal {
  const text = message.length <= MAX_REFUSAL ? message.trim() : '';
  const policies = between(text, POLICIES_HEAD, POLICIES_TAIL);
  if (policies !== null) {
    const more = /^(".*") and (\d{1,6}) more$/s.exec(policies);
    if (more?.[1] !== undefined && more[2] !== undefined) return { kind: 'policies', names: more[1], more: Number(more[2]) };
    if (/^".*"$/s.test(policies)) return { kind: 'policies', names: policies, more: 0 };
  }
  const routes = between(text, ROUTES_HEAD, ROUTES_TAIL);
  if (routes !== null) {
    const words = routes.split(', ');
    const events = words.filter(isNotifyEvent);
    if (events.length === words.length) return { kind: 'routes', events };
  }
  if (field === 'escalation_policies') return { kind: 'policies', names: '', more: 0 };
  if (field === 'routes') return { kind: 'routes', events: [] };
  return { kind: 'other' };
}

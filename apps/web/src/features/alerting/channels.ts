// G3 channel dialog: the draft of a channel, its field errors and the bodies of POST /channels and PATCH /channels/{id}.
// Pure functions; the dialog (ChannelDialog.tsx) renders them. Secrets are references by name (`{secret: name}`), never values.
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

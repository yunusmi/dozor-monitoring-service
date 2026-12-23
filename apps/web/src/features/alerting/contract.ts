// The only file of this feature that imports @dozor/contracts. Everything else imports from here.
import { CHECK_KINDS, ClockTime, Email, IanaTimeZone, Name, SecretName, Url, toClient } from '@dozor/contracts/common';
import { AlertRulesRequest, AlertRulesResponse, MAX_METRICS_PER_KIND } from '@dozor/contracts/alerting';
import {
  Channel,
  ChannelDeliveryStats,
  ChannelTestAllResult,
  ChannelTestResult,
  CreateChannelRequest,
  EmailConfig,
  TelegramConfig,
  UpdateChannelRequest,
} from '@dozor/contracts/channels';
import { Secret } from '@dozor/contracts/secrets';
import { CHAT_PROOF_CODE, ChatProof, telegramChatProofList } from '@dozor/contracts/telegram';
import { Digest } from '@dozor/contracts/digest';
import { RoutesResponse } from '@dozor/contracts/routes';
import { MAX_TEMPLATE_LENGTH, Template } from '@dozor/contracts/templates';

export { MAX_TEMPLATE_LENGTH, MAX_METRICS_PER_KIND };

const CLIENT_RULES = toClient(AlertRulesResponse);
const CLIENT_CHANNEL = toClient(Channel);
const CLIENT_ROUTES = toClient(RoutesResponse);
const CLIENT_DIGEST = toClient(Digest('res'));
const CLIENT_TEMPLATE = toClient(Template);

export type RulesRecord = NonNullable<ReturnType<typeof parseRules>>;
export type ChannelRecord = NonNullable<ReturnType<typeof parseChannel>>;
export type RoutesRecord = NonNullable<ReturnType<typeof parseRoutes>>;
export type DigestRecord = NonNullable<ReturnType<typeof parseDigest>>;
export type TemplateRecord = NonNullable<ReturnType<typeof parseTemplate>>;
export type RuleSet = RulesRecord['defaults'];

export function parseRules(raw: unknown) {
  const p = CLIENT_RULES.safeParse(raw);
  return p.success ? p.data : null;
}
export function parseChannel(raw: unknown) {
  const p = CLIENT_CHANNEL.safeParse(raw);
  return p.success ? p.data : null;
}
export function parseRoutes(raw: unknown) {
  const p = CLIENT_ROUTES.safeParse(raw);
  return p.success ? p.data : null;
}
export function parseDigest(raw: unknown) {
  const p = CLIENT_DIGEST.safeParse(raw);
  return p.success ? p.data : null;
}
export function parseTemplate(raw: unknown) {
  const p = CLIENT_TEMPLATE.safeParse(raw);
  return p.success ? p.data : null;
}

/** Would the contract refuse this body? The last gate before a PUT (the screen shows its own field errors first). */
export const rulesBodyIsValid = (body: unknown): boolean => AlertRulesRequest.safeParse(body).success;

export const clockTimeIsValid = (v: string): boolean => ClockTime.safeParse(v).success;
export const timeZoneIsValid = (v: string): boolean => IanaTimeZone.safeParse(v).success;

// ---- channels (G3) ----

const CLIENT_TEST_RESULT = toClient(ChannelTestResult);
const CLIENT_SECRET = toClient(Secret);
const TELEGRAM_CONFIG = TelegramConfig('req');
const EMAIL_CONFIG = EmailConfig('req');
const emailListFits = (addresses: readonly string[]): boolean => EMAIL_CONFIG.safeParse({ addresses }).success;

export function parseTestResult(raw: unknown) {
  const p = CLIENT_TEST_RESULT.safeParse(raw);
  return p.success ? p.data : null;
}
const CLIENT_DELIVERY_STATS = toClient(ChannelDeliveryStats);
const CLIENT_TEST_ALL = toClient(ChannelTestAllResult);
export function parseDeliveryStats(raw: unknown) {
  const p = CLIENT_DELIVERY_STATS.safeParse(raw);
  return p.success ? p.data : null;
}
export function parseTestAllResult(raw: unknown) {
  const p = CLIENT_TEST_ALL.safeParse(raw);
  return p.success ? p.data : null;
}
export function parseSecretRow(raw: unknown) {
  const p = CLIENT_SECRET.safeParse(raw);
  return p.success ? p.data : null;
}

export const channelNameIsValid = (v: string): boolean => Name.safeParse(v).success;
export const emailIsValid = (v: string): boolean => Email.safeParse(v).success;
export const webhookUrlIsValid = (v: string): boolean => Url.safeParse(v).success;
export const secretNameIsValid = (v: string): boolean => SecretName.safeParse(v).success;
/** The chat id rule of the contract (1-64 characters of clean text); the contract does not fix its form further. */
export const chatIdIsValid = (v: string): boolean => TELEGRAM_CONFIG.shape.chat_id.safeParse(v).success;
/** How many addresses one e-mail channel may name: the bound of EmailConfig (a test holds the two together). */
export const MAX_EMAIL_ADDRESSES = 20;
/** Does the contract take this list of addresses (count and form)? */
export const emailListIsValid = emailListFits;
/** Would the contract refuse this body? The last gate before a POST or PATCH (the dialog shows its own field errors first). */
export const createChannelBodyIsValid = (body: unknown): boolean => CreateChannelRequest.safeParse(body).success;
export const updateChannelBodyIsValid = (body: unknown): boolean => UpdateChannelRequest.safeParse(body).success;

// ---- the chat of a channel on the shared Telegram bot (G3, T-433; API T-372) ----

const CLIENT_CHAT_PROOF = toClient(ChatProof);
const CLIENT_CHAT_PROOF_LIST = toClient(telegramChatProofList.response);

/** POST /telegram/chat-proofs. The client schema keeps no regex: the form of the code and the link is checked by the caller (source.ts). */
export function parseChatProof(raw: unknown) {
  const p = CLIENT_CHAT_PROOF.safeParse(raw);
  return p.success ? p.data : null;
}
/** GET /telegram/chat-proofs. */
export function parseChatProofList(raw: unknown) {
  const p = CLIENT_CHAT_PROOF_LIST.safeParse(raw);
  return p.success ? p.data : null;
}
/** The form of a code (60 characters of base64url), the contract's own rule. */
export const chatProofCodeIsValid = (v: string): boolean => CHAT_PROOF_CODE.test(v);

/** Check kinds this client knows (the contract's list). A kind of a newer server is not one of them. */
export const isKnownKind = (kind: string): boolean => (CHECK_KINDS as readonly string[]).includes(kind);

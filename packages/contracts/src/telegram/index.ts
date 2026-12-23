// Telegram (T-053, moved here by T-301): the webhook the bot posts to and the X8 banner of chats that refuse messages.
//  - telegram.webhook: what Telegram posts (an Update). The secret header X-Telegram-Bot-Api-Secret-Token is checked by the API before
//    this descriptor is used (apps/api modules/telegram secret.ts), so the route is public in the sense of "no session or token". The
//    body is Telegram's format, not ours: the Bot API adds fields at any time, so unknown keys are dropped, never refused (a refused
//    update would be sent again and again). The answer may carry one Bot API method (answerCallbackQuery), which Telegram runs for the
//    bot of the webhook, so the API never needs a bot token. T-302: a `/start <code>` message of the shared bot links a Telegram
//    account (code from me.telegram.link) and is answered with one sendMessage into that private chat.
//  - telegram.problems: the X8 banner «Telegram не принимает сообщения» (features/states NoticeBanner kind `channel`: queued, minutes).
//  - telegram.chatProof.issue / telegram.chatProof.list (T-372, owner answer to Q-114): the chat of a channel on the shared Dozor bot is
//    used only after a one-time code of the channel was posted inside that chat (`/start@<bot> <code>`, also through the
//    `?startgroup=<code>` link); the chat id is taken from that Telegram update, never from a client. The list says which chats are
//    confirmed.
import { z } from 'zod';
import { NONE, PUBLIC, Timestamp, USER, Uuid, defineEndpoint, list, obj, text } from '../common/index.ts';

/** Telegram ids have at most 52 significant bits (Bot API, "Integer"); chats of groups are negative. */
const TgId = z.int().min(-(2 ** 52)).max(2 ** 52);
/** update_id and message_id are positive 32-bit numbers in practice; bounded as ids. */
const TgCounter = z.int().min(0).max(2 ** 52);

const TgUser = z.object({ id: TgId, is_bot: z.boolean().optional(), language_code: z.string().max(35).optional() });
const TgChat = z.object({ id: TgId, type: z.string().max(20) });
/**
 * The chat of a message or a channel post, with its `title` (groups and channels, at most 128 characters at Telegram; T-372 keeps it
 * with a confirmed chat): read as it comes, cleaned by the API; a title of another form is dropped, never refuses the update.
 */
const TgPostChat = TgChat.extend({ title: z.string().max(1024).optional().catch(undefined) });

/**
 * Only the presence of the field counts (T-372: a forwarded post): any value becomes `true`, so a value of an unexpected form still
 * marks the post as forwarded and never refuses the update.
 */
const Present = z.literal(true).optional().catch(true);

/**
 * A message or a channel post as the webhook reads it. Telegram's text is at most 4096 characters; `from` is missing in some chats.
 * The forward fields (Bot API 7.0 `forward_origin`, the older `forward_from`, `forward_from_chat`, `forward_sender_name`, `forward_date`)
 * and `is_automatic_forward` (a post of a linked channel repeated in its discussion group) mark a post written somewhere else.
 */
const TgMessage = z.object({
  message_id: TgCounter,
  from: TgUser.optional(),
  chat: TgPostChat,
  text: z.string().max(4096).optional(),
  is_automatic_forward: z.boolean().optional().catch(true),
  forward_origin: Present,
  forward_from: Present,
  forward_from_chat: Present,
  forward_sender_name: Present,
  forward_date: Present,
});

/** The part of an Update the webhook reads; other keys are dropped, other kinds of update are answered and ignored. */
export const TelegramUpdate = z.object({
  update_id: TgCounter,
  /**
   * A message to the bot: `/start <code>` in a private chat of the shared bot links a Telegram account (T-302); `/start <code>` with
   * the code of a channel in a group or supergroup confirms that chat for the channel (T-372). Every other message is answered with
   * nothing.
   * NEVER refuses the update (T-302 review r1): a message that is malformed or out of bounds (a long emoji text in a company bot's
   * group, a field Telegram widens one day) becomes undefined, exactly what it was before T-302. A refused update is sent by Telegram
   * again and again and holds up the presses of that bot behind it. The handlers cap the text again and ignore what they cannot use.
   */
  message: TgMessage.optional().catch(undefined),
  /** A post in a Telegram channel the bot administers (T-372): only `/start <code>` of a Dozor channel is read. Never refuses the update. */
  channel_post: TgMessage.optional().catch(undefined),
  callback_query: z
    .object({
      id: z.string().min(1).max(100),
      from: TgUser,
      message: z.object({ message_id: TgCounter, chat: TgChat }).optional(),
      data: z.string().max(64).optional(),
    })
    .optional(),
});

/**
 * The answer: the method first, then the empty answer. The API sends the parsed answer, so a member that matches less must come
 * later (an empty object would match the method answer too and drop its fields).
 */
export const WebhookAnswer = z.union([
  z.object({ method: z.literal('answerCallbackQuery'), callback_query_id: z.string().max(100), text: text(200), show_alert: z.boolean() }),
  /**
   * T-302: the answer to `/start <code>`, only into the private chat of the person who sent it (chat id = that person's id). T-372: the
   * answer to the code of a channel, only into the chat the code was posted in.
   */
  z.object({ method: z.literal('sendMessage'), chat_id: TgId, text: text(200) }),
  z.object({}),
]);

/**
 * `shared` (the Dozor bot, INTERIM Q-11/Q-114) or the id of the telegram channel of a company bot. The API reads the path the same way
 * before the pipeline (secret.ts botOfPath, letter case ignored); the bot of a channel id is bound to the company of the button (ack.ts).
 */
export const WebhookBot = z
  .string()
  .max(36)
  .regex(/^(?:[Ss][Hh][Aa][Rr][Ee][Dd]|[0-9A-Fa-f]{8}-[0-9A-Fa-f]{4}-[0-9A-Fa-f]{4}-[0-9A-Fa-f]{4}-[0-9A-Fa-f]{12})$/);
export const WebhookParams = z.strictObject({ bot: WebhookBot });

export const telegramWebhook = defineEndpoint({
  ...NONE,
  id: 'telegram.webhook',
  method: 'POST',
  path: '/api/v1/telegram/webhook/{bot}',
  auth: PUBLIC,
  params: WebhookParams,
  body: TelegramUpdate,
  response: WebhookAnswer,
  status: 200,
  audited: false,
  idempotent: false,
  summary: 'Updates of the Telegram bot (secret header checked before the pipeline)',
});

export const CHAT_PROBLEM_KINDS = ['bot_removed', 'no_rights', 'chat_not_found', 'topic_not_found', 'chat_migrated', 'bot_token_invalid'] as const;

export const ChatProblemView = z.object({
  channel_id: Uuid,
  name: text(120),
  problem: z.enum(CHAT_PROBLEM_KINDS),
  since: Timestamp,
  /** Telegram messages of the channel still waiting in the queue. */
  queued: z.int().min(0),
  /** Minutes until the oldest of them expires; null when none waits. */
  expires_in_min: z.int().min(0).nullable(),
});

/**
 * Company-wide like channels.list (T-301, T-303 review): action `view` has the reach `company`, so a member limited to some environments
 * is refused with env_scope_denied (Q-51 point 3 does not list channels among the company-wide reads of such a member).
 */
export const telegramProblems = defineEndpoint({
  ...NONE,
  id: 'telegram.problems',
  action: 'view',
  method: 'GET',
  path: '/api/v1/telegram/problems',
  auth: USER,
  response: z.object({ items: list(ChatProblemView, 100) }),
  summary: 'Telegram chats of the company that do not take messages (X8)',
});

// ---- the chat of a channel on the shared bot (T-372, Q-114) ----

/** The code of a channel: 60 characters of base64url (Telegram allows 64 of [A-Za-z0-9_-] in a start parameter). */
export const CHAT_PROOF_CODE = /^[A-Za-z0-9_-]{60}$/;

export const ChatProofRequest = obj('req', { channel_id: Uuid });

/**
 * A one-time code for a telegram channel without a bot of its own. Post `start_command` in the chat (the bot must be in it), or open
 * `url`: Telegram offers to add the bot to a group and posts the command there. Only the newest code of a channel works, once, until
 * `expires_at`, and a few wrong codes for the channel void it. The answer is never stored for an Idempotency-Key replay: the code is a
 * bearer credential until it is used.
 */
export const ChatProof = z.object({
  code: z.string().max(64).regex(CHAT_PROOF_CODE),
  start_command: text(200, 1),
  url: text(200, 1),
  expires_at: Timestamp,
});

/** Whether the chat of a telegram channel on the shared bot is confirmed (only such channels are listed). */
export const ChatProofState = z.object({
  channel_id: Uuid,
  /** The stored chat is the one a code was posted in: the shared bot writes to it. */
  confirmed: z.boolean(),
  confirmed_at: Timestamp.nullable(),
  /**
   * The title of the confirmed chat at the confirmation (cleaned of control and format characters, at most 64 code points), null when
   * not confirmed or Telegram sent none. Whoever holds a code can confirm their own chat: a chat the admin does not know means a leaked
   * code. Chosen by the owner of that chat: shown as text only.
   */
  chat_title: text(128).nullable(),
  chat_type: z.enum(['group', 'supergroup', 'channel']).nullable(),
  /** The expiry of a code that can still be used; null when there is none. */
  code_expires_at: Timestamp.nullable(),
});

/** Issue the confirmation code of a channel on the shared bot (T-372); 503 `unavailable` while the server has no shared bot configured. */
export const telegramChatProofIssue = defineEndpoint({
  ...NONE,
  id: 'telegram.chatProof.issue',
  action: 'integrations.manage',
  minRole: 'admin',
  storeResponse: false,
  method: 'POST',
  path: '/api/v1/telegram/chat-proofs',
  auth: USER,
  body: ChatProofRequest,
  response: ChatProof,
  status: 200,
  summary: 'A one-time code that confirms the chat of a channel on the shared Telegram bot',
});

/** Company-wide like channels.list: a member limited to some environments is refused. */
export const telegramChatProofList = defineEndpoint({
  ...NONE,
  id: 'telegram.chatProof.list',
  action: 'view',
  method: 'GET',
  path: '/api/v1/telegram/chat-proofs',
  auth: USER,
  response: z.object({ items: list(ChatProofState, 500) }),
  summary: 'Which chats of the channels on the shared Telegram bot are confirmed',
});

export const endpoints = [telegramWebhook, telegramProblems, telegramChatProofIssue, telegramChatProofList] as const;

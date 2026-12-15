// Telegram (T-053, moved here by T-301): the webhook the bot posts to and the X8 banner of chats that refuse messages.
//  - telegram.webhook: what Telegram posts (an Update). The secret header X-Telegram-Bot-Api-Secret-Token is checked by the API before
//    this descriptor is used (apps/api modules/telegram secret.ts), so the route is public in the sense of "no session or token". The
//    body is Telegram's format, not ours: the Bot API adds fields at any time, so unknown keys are dropped, never refused (a refused
//    update would be sent again and again). The answer may carry one Bot API method (answerCallbackQuery), which Telegram runs for the
//    bot of the webhook, so the API never needs a bot token. T-302: a `/start <code>` message of the shared bot links a Telegram
//    account (code from me.telegram.link) and is answered with one sendMessage into that private chat.
//  - telegram.problems: the X8 banner «Telegram не принимает сообщения» (features/states NoticeBanner kind `channel`: queued, minutes).
import { z } from 'zod';
import { NONE, PUBLIC, Timestamp, USER, Uuid, defineEndpoint, list, text } from '../common/index.ts';

/** Telegram ids have at most 52 significant bits (Bot API, "Integer"); chats of groups are negative. */
const TgId = z.int().min(-(2 ** 52)).max(2 ** 52);
/** update_id and message_id are positive 32-bit numbers in practice; bounded as ids. */
const TgCounter = z.int().min(0).max(2 ** 52);

const TgUser = z.object({ id: TgId, is_bot: z.boolean().optional(), language_code: z.string().max(35).optional() });
const TgChat = z.object({ id: TgId, type: z.string().max(20) });

/** The part of an Update the webhook reads; other keys are dropped, other kinds of update are answered and ignored. */
export const TelegramUpdate = z.object({
  update_id: TgCounter,
  /**
   * A message to the bot (T-302): only `/start <code>` in a private chat of the shared bot is read (linking a Telegram account), every
   * other message is answered with nothing. Telegram's text is at most 4096 characters; `from` is missing in some chats.
   * NEVER refuses the update (T-302 review r1): a message that is malformed or out of bounds (a long emoji text in a company bot's
   * group, a field Telegram widens one day) becomes undefined, exactly what it was before T-302. A refused update is sent by Telegram
   * again and again and holds up the presses of that bot behind it. The link handler caps the text again and ignores what it cannot use.
   */
  message: z
    .object({ message_id: TgCounter, from: TgUser.optional(), chat: TgChat, text: z.string().max(4096).optional() })
    .optional()
    .catch(undefined),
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
  /** T-302: the answer to `/start <code>`, only into the private chat of the person who sent it (chat id = that person's id). */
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

export const endpoints = [telegramWebhook, telegramProblems] as const;

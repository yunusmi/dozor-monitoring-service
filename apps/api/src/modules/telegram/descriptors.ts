// TODO-contracts (T-053 follow-up): move to packages/contracts/src/telegram and add to all-endpoints, as the public module does.
//  - telegram.webhook: what Telegram posts (an Update); the answer may carry one Bot API method (answerCallbackQuery), which Telegram
//    runs for the bot of the webhook, so the API never needs a bot token.
//  - telegram.problems: the X8 banner «Telegram не принимает сообщения» (features/states NoticeBanner kind `channel`: queued, minutes).
import { z } from 'zod';
import { NONE, PUBLIC, Timestamp, USER, Uuid, defineEndpoint, list, text } from '@dozor/contracts/common';

const TgUser = z.object({ id: z.int(), is_bot: z.boolean().optional(), language_code: z.string().max(35).optional() });
const TgChat = z.object({ id: z.int(), type: z.string().max(20) });

/** The part of an Update the webhook reads; other keys are dropped, other kinds of update are answered and ignored. */
export const TelegramUpdate = z.object({
  update_id: z.int(),
  callback_query: z
    .object({
      id: z.string().min(1).max(100),
      from: TgUser,
      message: z.object({ message_id: z.int(), chat: TgChat }).optional(),
      data: z.string().max(64).optional(),
    })
    .optional(),
});

export const WebhookAnswer = z.union([
  z.strictObject({}),
  z.strictObject({ method: z.literal('answerCallbackQuery'), callback_query_id: z.string().max(100), text: text(200), show_alert: z.boolean() }),
]);

export const WebhookParams = z.strictObject({ bot: z.string().min(1).max(64) });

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

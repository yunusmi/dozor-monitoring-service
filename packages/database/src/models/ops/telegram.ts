import { type InferAttributes, type InferCreationAttributes, Model, type Sequelize } from 'sequelize';
import { text, time, uuid, uuidPk } from './columns.ts';
import type { TELEGRAM_CHAT_PROBLEMS } from './values.ts';

// The X8 banner «Telegram не принимает сообщения» (T-300, migration 0004-05).

export function defineTelegramChatProblem(sequelize: Sequelize) {
  /**
   * A Telegram channel of the company whose chat refused the last message: written by the worker's Telegram sender (marked on a refusal,
   * deleted when the chat takes a message again), read by GET /api/v1/telegram/problems. `since`: when the current kind of problem
   * began; `lastSeenAt`: the last refusal. Codes only, never a chat id or a text.
   */
  class TelegramChatProblem extends Model<InferAttributes<TelegramChatProblem>, InferCreationAttributes<TelegramChatProblem>> {
    declare orgId: string;
    declare channelId: string;
    declare problem: (typeof TELEGRAM_CHAT_PROBLEMS)[number];
    declare since: Date;
    declare lastSeenAt: Date;
  }
  TelegramChatProblem.init(
    {
      orgId: uuidPk('org_id'),
      channelId: uuidPk('channel_id'),
      problem: text('problem'),
      since: time('since'),
      lastSeenAt: time('last_seen_at'),
    },
    { sequelize, tableName: 'telegram_chat_problems' },
  );
  return TelegramChatProblem;
}

export function defineTelegramClaim(sequelize: Sequelize) {
  /**
   * The right of one Telegram /start to take a Telegram account from other Dozor accounts (T-371, migration 0004-18): the Telegram id, a
   * row of the caller that lets its transaction read and delete the telegram contacts of exactly that id. Written and deleted again inside
   * the transaction of the /start, so the table is empty outside one; the key is the id alone, so two links of one Telegram account wait.
   */
  class TelegramClaim extends Model<InferAttributes<TelegramClaim>, InferCreationAttributes<TelegramClaim>> {
    declare userId: string;
    declare telegramId: string;
  }
  TelegramClaim.init(
    {
      userId: uuid('user_id'),
      telegramId: { ...text('telegram_id'), primaryKey: true },
    },
    { sequelize, tableName: 'telegram_claims' },
  );
  return TelegramClaim;
}

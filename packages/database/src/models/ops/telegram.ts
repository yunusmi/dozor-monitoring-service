import { type InferAttributes, type InferCreationAttributes, Model, type Sequelize } from 'sequelize';
import { text, time, uuidPk } from './columns.ts';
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

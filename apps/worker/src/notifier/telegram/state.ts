// The state of the X8 banner «Telegram не принимает сообщения»: a chat of the company that refused the last message (bot removed,
// no rights, chat or topic gone, chat migrated, company bot token invalid). The sender marks it on a refusal and clears it on the next
// message the chat takes; the API reads it (apps/api/src/modules/telegram, GET /api/v1/telegram/problems) with the alerts still queued.
//
// Needs the table telegram_chat_problems (migration of the T-053 follow-up; the snippet is in README.md here). Until it exists the
// composition passes no store: the sender then only logs the refusal (notifier.telegram_chat_refused).
import type { Query } from '../core/rows.ts';
import type { ChatProblem } from './api.ts';

export interface ChatProblemStore {
  /** The chat of `channelId` refused a message for `problem` (in the scope of the company). */
  mark(query: Query, orgId: string, channelId: string, problem: ChatProblem): Promise<void>;
  /** The chat of `channelId` took a message: no banner any more. */
  clear(query: Query, orgId: string, channelId: string): Promise<void>;
}

/**
 * The rows of telegram_chat_problems. `since` is when the current problem began (a new kind of problem starts it again), `last_seen_at`
 * the last refusal. The company row is KEY SHARE locked before the insert (backend rules: an insert that references orgs), the channel row
 * too (its foreign key), so a channel deleted meanwhile makes the insert a no-op instead of a deadlock.
 */
export const SQL_CHAT_PROBLEMS: ChatProblemStore = {
  async mark(query, orgId, channelId, problem) {
    await query('SELECT id FROM orgs WHERE id = $1 FOR KEY SHARE', [orgId]);
    const channel = await query('SELECT id FROM notification_channels WHERE org_id = $1 AND id = $2 FOR KEY SHARE', [orgId, channelId]);
    if (channel.length === 0) return;
    await query(
      `INSERT INTO telegram_chat_problems (org_id, channel_id, problem, since, last_seen_at) VALUES ($1, $2, $3, now(), now())
       ON CONFLICT (org_id, channel_id) DO UPDATE SET problem = EXCLUDED.problem, last_seen_at = EXCLUDED.last_seen_at,
         since = CASE WHEN telegram_chat_problems.problem = EXCLUDED.problem THEN telegram_chat_problems.since ELSE EXCLUDED.since END`,
      [orgId, channelId, problem],
    );
  },
  async clear(query, orgId, channelId) {
    await query('DELETE FROM telegram_chat_problems WHERE org_id = $1 AND channel_id = $2', [orgId, channelId]);
  },
};

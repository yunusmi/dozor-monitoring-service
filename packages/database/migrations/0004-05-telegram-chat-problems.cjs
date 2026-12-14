'use strict';
// The X8 banner «Telegram не принимает сообщения» (T-300, follow-up of T-053): a Telegram channel of the company whose chat refused the last
// message (bot removed, no rights, chat or topic gone, chat migrated, company bot token invalid). One row per channel at most.
//   - the worker's Telegram sender (apps/worker notifier/telegram state.ts) marks it on a refusal (INSERT ... ON CONFLICT DO UPDATE, the
//     company and channel rows KEY SHARE locked first) and deletes it when the chat takes a message again;
//   - the API reads it (GET /api/v1/telegram/problems) with the Telegram deliveries of the channel still waiting in the outbox.
// `since`: when the current kind of problem began (another kind starts it again); `last_seen_at`: the last refusal.
// The row goes with its channel and its company (ON DELETE CASCADE). Codes only: no chat id, no text, no token.
// The kinds are CHAT_PROBLEMS of the worker (notifier/telegram/api.ts) and CHAT_PROBLEM_KINDS of the API (telegram/descriptors.ts).
// Old code on the new schema works unchanged (nothing before T-300 reads or writes the table); the worker and the API of T-300 need it first.
const { TIME, migration, rls, tenantPolicy } = require('../config/migration.cjs');

const PROBLEMS = "'bot_removed', 'no_rights', 'chat_not_found', 'topic_not_found', 'chat_migrated', 'bot_token_invalid'";

module.exports = migration(__filename, {
  up: [
    `CREATE TABLE public.telegram_chat_problems (
       org_id uuid NOT NULL CONSTRAINT telegram_chat_problems_org_fkey REFERENCES public.orgs (id) ON DELETE CASCADE,
       channel_id uuid NOT NULL,
       problem text NOT NULL CONSTRAINT telegram_chat_problems_problem_check CHECK (problem IN (${PROBLEMS})),
       since ${TIME} NOT NULL,
       last_seen_at ${TIME} NOT NULL,
       CONSTRAINT telegram_chat_problems_seen_check CHECK (last_seen_at >= since),
       CONSTRAINT telegram_chat_problems_pkey PRIMARY KEY (org_id, channel_id),
       CONSTRAINT telegram_chat_problems_channel_fkey FOREIGN KEY (org_id, channel_id)
         REFERENCES public.notification_channels (org_id, id) ON DELETE CASCADE
     );
     ${rls('telegram_chat_problems')}
     ${tenantPolicy('telegram_chat_problems')}
     GRANT SELECT, INSERT (org_id, channel_id, problem, since, last_seen_at), UPDATE (problem, since, last_seen_at), DELETE
       ON public.telegram_chat_problems TO dozor_app;`,
  ],
  down: ['DROP TABLE public.telegram_chat_problems;'],
});

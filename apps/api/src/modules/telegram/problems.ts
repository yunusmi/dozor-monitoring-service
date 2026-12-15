// The X8 banner: Telegram channels of the company whose chat refuses messages (written by the worker's Telegram sender), with the
// Telegram deliveries of the channel still waiting in the outbox and the minutes until the oldest one expires (60 min after its
// creation or due time, the outbox expiry of core). Needs the table telegram_chat_problems (migration of the T-053 follow-up, README.md).
// A disabled channel is left out (T-363): the sender cancels its deliveries and never clears its row; the channel PATCH deletes the row
// too (alerting channels-store.ts clearTelegramProblemOnChange), this filter also covers a row marked again after that.
import { SPEC_OUTBOX_POLICY } from '@dozor/core/notify';
import type { Query } from '../incidents/escalate.ts';
import { CHAT_PROBLEM_KINDS } from '@dozor/contracts/telegram';

export interface ProblemView {
  readonly channel_id: string;
  readonly name: string;
  readonly problem: (typeof CHAT_PROBLEM_KINDS)[number];
  readonly since: string;
  readonly queued: number;
  readonly expires_in_min: number | null;
}

const MAX_ITEMS = 100;

export async function readProblems(query: Query, orgId: string, nowMs: number): Promise<ProblemView[]> {
  const rows = await query(
    `SELECT p.channel_id, c.name, p.problem, p.since, q.queued, q.oldest
       FROM telegram_chat_problems p
       JOIN notification_channels c ON c.org_id = p.org_id AND c.id = p.channel_id AND c.enabled
       CROSS JOIN LATERAL (
         SELECT count(*)::int AS queued,
                min(GREATEST(o.created_at, LEAST(coalesce(o.due_at, o.created_at), o.created_at + interval '60 minutes'))) AS oldest
           FROM outbox o
          WHERE o.org_id = p.org_id AND o.status = 'pending' AND o.kind = 'notify' AND o.payload->>'source' = 'delivery'
            AND o.payload->>'channel' = 'telegram' AND o.payload->'target'->>'channelId' = p.channel_id::text
       ) q
      WHERE p.org_id = $1
      ORDER BY p.since, p.channel_id LIMIT ${MAX_ITEMS}`,
    [orgId],
  );
  return rows.flatMap((row): ProblemView[] => {
    const problem = CHAT_PROBLEM_KINDS.find((kind) => kind === row['problem']);
    const since = row['since'];
    if (problem === undefined || !(since instanceof Date)) return [];
    const oldest = row['oldest'];
    const left = oldest instanceof Date ? Math.max(0, Math.ceil((oldest.getTime() + SPEC_OUTBOX_POLICY.expiryMs - nowMs) / 60_000)) : null;
    return [{ channel_id: String(row['channel_id']), name: String(row['name']), problem, since: since.toISOString(), queued: Number(row['queued']), expires_in_min: left }];
  });
}

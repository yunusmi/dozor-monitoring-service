import type { AgentSignal, ChannelProblemSignal, ChannelsSignal, NoticeSource, SecretSignal } from './notices';

type Call = 'agents' | 'secrets' | 'telegram' | 'channels';

export interface FakeNotices extends NoticeSource {
  readonly calls: { agents: number; secrets: number };
  /** Calls of GET /telegram/problems and GET /channels, counted apart so that `calls` keeps its shape for the screens that compare it whole. */
  readonly channelCalls: { telegram: number; channels: number };
}

export interface FakeNoticeOptions {
  /** Called before every call; return an Error to fail it. */
  fail?: (call: Call) => Error | null;
  /** What GET /telegram/problems answers; none by default. */
  telegram?: readonly ChannelProblemSignal[];
  /** What GET /channels answers, counted; one enabled channel by default (no banner). */
  channels?: ChannelsSignal;
}

/** Stand-in for GET /agents, GET /secrets, GET /telegram/problems and GET /channels (tests, demo mode). */
export function createFakeNoticeSource(agents: readonly AgentSignal[] = [], secrets: readonly SecretSignal[] = [], options: FakeNoticeOptions = {}): FakeNotices {
  const calls = { agents: 0, secrets: 0 };
  const channelCalls = { telegram: 0, channels: 0 };
  const gate = async (call: Call): Promise<void> => {
    if (call === 'telegram' || call === 'channels') channelCalls[call] += 1;
    else calls[call] += 1;
    await Promise.resolve();
    const failure = options.fail?.(call) ?? null;
    if (failure !== null) throw failure;
  };
  return {
    calls,
    channelCalls,
    async agents() {
      await gate('agents');
      return agents;
    },
    async secrets() {
      await gate('secrets');
      return secrets;
    },
    async telegram() {
      await gate('telegram');
      return options.telegram ?? [];
    },
    async channels() {
      await gate('channels');
      return options.channels ?? { total: 1, enabled: 1 };
    },
  };
}

/**
 * The X8 mockup, relative to `now`: dev-box offline for 14 minutes, the Telegram chat that removed the bot with 3 alerts queued for
 * 60 more minutes, yc-root-ca expiring in 12 days (the mockup's 20 would be outside the 14-day window) and used by two checks.
 */
export function sampleNotices(now: number, envIds: readonly string[]): { agents: AgentSignal[]; secrets: SecretSignal[]; telegram: ChannelProblemSignal[] } {
  return {
    agents: [
      { id: 'a1111111-1111-4111-8111-111111111111', name: 'acme-dc-1', envIds, lastSeenAt: new Date(now - 5_000).toISOString(), status: 'online' },
      { id: 'a3333333-3333-4333-8333-333333333333', name: 'dev-box', envIds, lastSeenAt: new Date(now - 14 * 60_000).toISOString(), status: 'offline' },
    ],
    secrets: [
      { id: 's1111111-1111-4111-8111-111111111111', name: 'yc-root-ca', caExpiresAt: new Date(now + 12 * 86_400_000 + 3_600_000).toISOString(), usedBy: 2 },
      { id: 's2222222-2222-4222-8222-222222222222', name: 'pg-password', caExpiresAt: null, usedBy: 3 },
    ],
    telegram: [{ channelId: 'c1111111-1111-4111-8111-111111111111', name: 'Дежурные', problem: 'bot_removed', queued: 3, expiresInMin: 60 }],
  };
}

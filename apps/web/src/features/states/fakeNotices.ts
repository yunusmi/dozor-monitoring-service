import type { AgentSignal, NoticeSource, SecretSignal } from './notices';

export interface FakeNotices extends NoticeSource {
  readonly calls: { agents: number; secrets: number };
}

export interface FakeNoticeOptions {
  /** Called before every call; return an Error to fail it. */
  fail?: (call: 'agents' | 'secrets') => Error | null;
}

/** Stand-in for GET /agents and GET /secrets (tests, demo mode). */
export function createFakeNoticeSource(agents: readonly AgentSignal[] = [], secrets: readonly SecretSignal[] = [], options: FakeNoticeOptions = {}): FakeNotices {
  const calls = { agents: 0, secrets: 0 };
  const gate = async (call: 'agents' | 'secrets'): Promise<void> => {
    calls[call] += 1;
    await Promise.resolve();
    const failure = options.fail?.(call) ?? null;
    if (failure !== null) throw failure;
  };
  return {
    calls,
    async agents() {
      await gate('agents');
      return agents;
    },
    async secrets() {
      await gate('secrets');
      return secrets;
    },
  };
}

/** The X8 mockup, relative to `now`: dev-box offline for 14 minutes, yc-root-ca expiring in 20 days and used by two checks. */
export function sampleNotices(now: number, envIds: readonly string[]): { agents: AgentSignal[]; secrets: SecretSignal[] } {
  return {
    agents: [
      { id: 'a1111111-1111-4111-8111-111111111111', name: 'acme-dc-1', envIds, lastSeenAt: new Date(now - 5_000).toISOString(), status: 'online' },
      { id: 'a3333333-3333-4333-8333-333333333333', name: 'dev-box', envIds, lastSeenAt: new Date(now - 14 * 60_000).toISOString(), status: 'offline' },
    ],
    secrets: [
      { id: 's1111111-1111-4111-8111-111111111111', name: 'yc-root-ca', caExpiresAt: new Date(now + 20 * 86_400_000 + 3_600_000).toISOString(), usedBy: 2 },
      { id: 's2222222-2222-4222-8222-222222222222', name: 'pg-password', caExpiresAt: null, usedBy: 3 },
    ],
  };
}

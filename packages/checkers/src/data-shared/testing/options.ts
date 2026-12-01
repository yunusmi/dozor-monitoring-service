// Test code: one explicit choice for every parameter of the checkers. The product has no defaults for them.
export const POSTGRES_OPTIONS = { tlsMinVersion: 'TLSv1.2' } as const;

export const REDIS_OPTIONS = {
  tlsMinVersion: 'TLSv1.2',
  policy: { noTraffic: 'ok', unlimitedMemory: 'ok', hitRateWindow: 'since_start' },
  state: null,
} as const;

export const RABBIT_OPTIONS = {
  tlsMinVersion: 'TLSv1.2',
  policy: { queuesWithoutStats: 'ignore', emptyQueuesWithoutConsumers: 'count', brokerAlarm: 'fail' },
  limits: { maxQueues: 100, maxResponseBytes: 64 * 1024, maxStateGapMs: 600_000 },
  state: null,
} as const;

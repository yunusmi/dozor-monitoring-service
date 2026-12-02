// Against a real Redis: DOZOR_TEST_REDIS_URL=redis://:password@127.0.0.1:port (see integration.config.ts).
import { describe, expect, it } from 'vitest';
import type { Dial } from '../data-shared/index.ts';
import { requiredUrl } from '../data-shared/testing/integration.config.ts';
import { REDIS_OPTIONS } from '../data-shared/testing/options.ts';
import { runRedis } from './index.ts';

const url = requiredUrl('DOZOR_TEST_REDIS_URL');
const password = decodeURIComponent(url.password);
const base = { host: 'redis.integration.example', port: Number(url.port), password: { secret: 'redis' }, tls: false };
const dial: Dial = () => Promise.resolve({ ok: true, address: url.hostname });
const options = { ...REDIS_OPTIONS, clock: { now: () => Date.now() }, dial, timeoutMs: 10_000 };

describe('redis checker against a real server with a password and a memory limit', () => {
  it('reads the real INFO', async () => {
    const r = await runRedis(base, { password }, options);
    expect(r.error).toBeNull();
    expect(r.payload?.redis_version).toMatch(/^\d+\.\d+\.\d+$/);
    expect(r.payload?.used_memory).toBeGreaterThan(0);
    expect(r.payload?.maxmemory).toBeGreaterThan(0);
    expect(r.payload?.memory_state).toBe('limited');
    expect(r.payload?.connected_clients).toBeGreaterThan(0);
    expect(['measured', 'no_traffic']).toContain(r.payload?.hit_rate_state);
    expect(JSON.stringify(r)).not.toContain(password);
  });

  it('memory reaches 0 % and never 100 % of an almost empty server', async () => {
    expect((await runRedis({ ...base, max_mem_pct: 0 }, { password }, options)).error?.code).toBe('memory_high');
    expect((await runRedis({ ...base, max_mem_pct: 100 }, { password }, options)).error).toBeNull();
  });

  it('measures between two runs of the same server', async () => {
    const between = { ...options, policy: { ...options.policy, hitRateWindow: 'between_runs' as const } };
    const first = await runRedis(base, { password }, between);
    expect(first.payload?.hit_rate_state).toBe('no_baseline');
    expect(first.state).not.toBeNull();
    const second = await runRedis(base, { password }, { ...between, state: first.state });
    expect(['measured', 'no_traffic']).toContain(second.payload?.hit_rate_state);
  });

  it('reports a wrong and a missing password', async () => {
    expect((await runRedis(base, { password: `${password}-wrong` }, options)).error).toEqual({ code: 'auth_failed', params: {} });
    expect((await runRedis({ host: base.host, port: base.port, tls: false }, {}, options)).error?.code).toBe('auth_required');
  });

  it('does not talk plain text to a server that must speak TLS', async () => {
    const r = await runRedis({ ...base, tls: true }, { password }, { ...options, timeoutMs: 2000 });
    expect(['tls_failed', 'timeout']).toContain(r.error?.code);
  });
});

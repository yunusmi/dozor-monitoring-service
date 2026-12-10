// Webhook deliveries resolve the target name through the public resolvers of the configuration, never the machine (T-355).
import type { DnsQuery, DnsTransport } from '@dozor/checkers/cloud';
import { describe, expect, it } from 'vitest';
import { loadConfig, type WorkerConfig } from './config.ts';
import { webhookDnsOf } from './worker.ts';

const BASE = {
  DATABASE_URL: 'postgresql://dozor_app:x@127.0.0.1:5432/dozor',
  DATABASE_SYSTEM_URL: 'postgresql://dozor_system:x@127.0.0.1:5432/dozor',
  AMQP_URL: 'amqp://u:p@127.0.0.1:5672/v',
  REDIS_URL: 'redis://127.0.0.1:6379',
  WORKER_NOTIFIER: 'off',
};

function recording(): { direct: DnsTransport; asked: DnsQuery[] } {
  const asked: DnsQuery[] = [];
  return {
    asked,
    direct: {
      query: (query) => {
        asked.push(query);
        return Promise.resolve(['93.184.215.14']);
      },
    },
  };
}

const ask = (dns: DnsTransport): Promise<readonly string[]> =>
  dns.query({ name: 'hooks.example.com', type: 'A', server: null, timeoutMs: 1_000, signal: new AbortController().signal });

describe('webhookDnsOf', () => {
  it('sends a webhook name to the configured public resolvers', async () => {
    const net = recording();
    const config = loadConfig({ ...BASE, CLOUD_PROBE_RESOLVERS: '9.9.9.9, 8.8.8.8' });
    await expect(ask(webhookDnsOf(config, net.direct))).resolves.toEqual(['93.184.215.14']);
    expect(net.asked.map((q) => q.server)).toEqual([{ address: '9.9.9.9', port: 53 }]);
  });

  it('a configuration without cloud probe settings (built before T-355) uses the default public resolvers', async () => {
    const net = recording();
    const { appDatabase, systemDatabase, amqpUrl, redisUrl, locations, scheduler, prefetch, notifier } = loadConfig(BASE);
    const config: WorkerConfig = { appDatabase, systemDatabase, amqpUrl, redisUrl, locations, scheduler, prefetch, notifier };
    await ask(webhookDnsOf(config, net.direct));
    expect(net.asked.map((q) => q.server)).toEqual([{ address: '1.1.1.1', port: 53 }]);
  });

  it('a query that names its server is passed on unchanged', async () => {
    const net = recording();
    const server = { address: '208.67.222.222', port: 53 };
    await webhookDnsOf(loadConfig(BASE), net.direct).query({ name: 'x.example.com', type: 'A', server, timeoutMs: 1_000, signal: new AbortController().signal });
    expect(net.asked[0]?.server).toEqual(server);
  });
});

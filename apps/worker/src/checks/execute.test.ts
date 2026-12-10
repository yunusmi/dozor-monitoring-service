// A run of the cloud resolves every name through the public resolvers of its network profile and never dials Dozor's own
// addresses (T-355). The network is fake: nothing leaves the machine.
import type { Dialer, DnsQuery, DnsTransport } from '@dozor/checkers/cloud';
import { describe, expect, it } from 'vitest';
import { executeTask } from './execute.ts';
import { CLOUD_NETWORK, cloudNetwork, type NetworkProfile } from './rules.ts';
import type { CheckTask } from './task.ts';

const RESOLVER = { address: '9.9.9.9', port: 53 };
const OWN = '93.184.216.0/24';

function fakeNetwork(zone: Readonly<Record<string, readonly string[]>>): { direct: DnsTransport; dialer: Dialer; asked: DnsQuery[]; dialled: string[] } {
  const asked: DnsQuery[] = [];
  const dialled: string[] = [];
  return {
    asked,
    dialled,
    direct: {
      query: (query) => {
        asked.push(query);
        const answer = zone[`${query.type} ${query.name}`];
        return answer === undefined ? Promise.reject(Object.assign(new Error('no data'), { code: 'ENODATA' })) : Promise.resolve(answer);
      },
    },
    dialer: {
      dial: (target) => {
        dialled.push(target.address);
        return Promise.reject(Object.assign(new Error('refused'), { code: 'ECONNREFUSED' }));
      },
    },
  };
}

function task(kind: 'tcp' | 'dns', config: unknown, network: NetworkProfile): CheckTask {
  return { kind, config, baseUrl: null, secrets: {}, timeoutMs: 2_000, intervalS: 60, previous: null, nowMs: Date.now(), network };
}

const live = (): AbortSignal => new AbortController().signal;

describe('executeTask resolves through the public resolvers (T-355)', () => {
  it('a TCP check of a name asks the resolvers of the profile and dials the public answer', async () => {
    const net = fakeNetwork({ 'A db.example.com': ['93.184.215.14'] });
    const network = cloudNetwork({ denyCidrs: [OWN], resolvers: [RESOLVER] });
    await executeTask(task('tcp', { host: 'db.example.com', port: 5432 }, network), live(), net);
    expect(net.asked.length).toBeGreaterThan(0);
    expect(net.asked.every((q) => q.server?.address === RESOLVER.address && q.server.port === RESOLVER.port)).toBe(true);
    expect(net.dialled).toEqual(['93.184.215.14']);
  });

  it('a name of Dozor own addresses is never dialled and looks like a name that does not exist', async () => {
    const own = fakeNetwork({ 'A own.example.com': ['93.184.216.7'] });
    const network = cloudNetwork({ denyCidrs: [OWN], resolvers: [RESOLVER] });
    const denied = await executeTask(task('tcp', { host: 'own.example.com', port: 443 }, network), live(), own);
    expect(own.dialled).toEqual([]);
    const missing = await executeTask(task('tcp', { host: 'missing.example.com', port: 443 }, network), live(), fakeNetwork({}));
    expect(denied.result.outcome).toBe(missing.result.outcome);
    expect(denied.result.error).toBe(missing.result.error);
    // the same answer without the deny list is dialled: the refusal is the deny list's
    const open = fakeNetwork({ 'A own.example.com': ['93.184.216.7'] });
    await executeTask(task('tcp', { host: 'own.example.com', port: 443 }, cloudNetwork({ denyCidrs: [], resolvers: [RESOLVER] })), live(), open);
    expect(open.dialled).toEqual(['93.184.216.7']);
  });

  it('a profile without resolvers asks the default public ones, never the machine', async () => {
    const net = fakeNetwork({ 'A db.example.com': ['93.184.215.14'] });
    await executeTask(task('tcp', { host: 'db.example.com', port: 5432 }, CLOUD_NETWORK), live(), net);
    expect(net.asked.length).toBeGreaterThan(0);
    expect(net.asked.every((q) => q.server?.address === '1.1.1.1')).toBe(true);
  });

  it('a DNS check with its own resolver asks exactly that one; without one, the resolver of the profile', async () => {
    const net = fakeNetwork({ 'A www.example.com': ['93.184.215.14'] });
    const network = cloudNetwork({ denyCidrs: [OWN], resolvers: [RESOLVER] });
    const own = await executeTask(task('dns', { name: 'www.example.com', type: 'A', resolver: '8.8.4.4' }, network), live(), net);
    expect(own.result.outcome).toBe('ok');
    expect(net.asked.map((q) => q.server)).toEqual([{ address: '8.8.4.4', port: 53 }]);
    net.asked.length = 0;
    await executeTask(task('dns', { name: 'www.example.com', type: 'A' }, network), live(), net);
    expect(net.asked.map((q) => q.server)).toEqual([{ address: '1.1.1.1', port: 53 }]);
  });

  it('a DNS check whose resolver is one of Dozor own addresses asks nobody', async () => {
    const net = fakeNetwork({ 'A www.example.com': ['93.184.215.14'] });
    const network = cloudNetwork({ denyCidrs: [OWN], resolvers: [RESOLVER] });
    const result = await executeTask(task('dns', { name: 'www.example.com', type: 'A', resolver: '93.184.216.53' }, network), live(), net);
    expect(result.result.outcome).not.toBe('ok');
    expect(net.asked).toEqual([]);
  });

  it('a malformed list of resolvers is a fault of the runner, never the resolver of the machine', async () => {
    const net = fakeNetwork({ 'A db.example.com': ['93.184.215.14'] });
    const result = await executeTask(task('tcp', { host: 'db.example.com', port: 5432 }, { ...CLOUD_NETWORK, resolvers: [] }), live(), net);
    expect(result.result.outcome).toBe('no_data');
    expect(net.asked).toEqual([]);
    expect(net.dialled).toEqual([]);
  });
});

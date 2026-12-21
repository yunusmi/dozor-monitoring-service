import { describe, expect, it } from 'vitest';
import { addressesOf, edgeKey, matchedServices, MAX_TRAFFIC_EDGES_PER_DISCOVERY, newTrafficEdges } from './traffic-deps.ts';

describe('the host:port pairs of an address (T-401)', () => {
  it('a URL: its port, else the port of its scheme; the host in lower case, IPv6 without brackets; path, query and fragment ignored', () => {
    expect(addressesOf('https://API.example.com', 'http')).toEqual([{ host: 'api.example.com', port: 443 }]);
    expect(addressesOf('http://10.0.0.7', 'http')).toEqual([{ host: '10.0.0.7', port: 80 }]);
    expect(addressesOf('http://10.0.0.7:8080/health?x=1#a', 'http')).toEqual([{ host: '10.0.0.7', port: 8080 }]);
    expect(addressesOf('HTTPS://[FE80::1]:8443/', 'http')).toEqual([{ host: 'fe80::1', port: 8443 }]);
    expect(addressesOf('https://web.local?x', 'http')).toEqual([{ host: 'web.local', port: 443 }]);
  });

  it('a host list: each item, with its port or the standard port of the protocol of the service type', () => {
    expect(addressesOf('db-1.internal,db-2.internal:6432', 'postgres')).toEqual([
      { host: 'db-1.internal', port: 5432 },
      { host: 'db-2.internal', port: 6432 },
    ]);
    expect(addressesOf('cache', 'redis')).toEqual([{ host: 'cache', port: 6379 }]);
    expect(addressesOf('mq', 'rabbitmq')).toEqual([{ host: 'mq', port: 5672 }]);
    expect(addressesOf('k1,k2:9093', 'kafka')).toEqual([
      { host: 'k1', port: 9092 },
      { host: 'k2', port: 9093 },
    ]);
    expect(addressesOf('[::1]:5432,fe80::2', 'postgres')).toEqual([
      { host: '::1', port: 5432 },
      { host: 'fe80::2', port: 5432 },
    ]);
  });

  it('no port known: a host without a port of a type that names no protocol gives nothing; one with a port does', () => {
    for (const type of ['http', 'server', 'cron', 'k8s', 'unknown', 'constructor', '__proto__']) expect(addressesOf('node-1', type)).toEqual([]);
    expect(addressesOf('node-1:9100', 'server')).toEqual([{ host: 'node-1', port: 9100 }]);
    expect(addressesOf('fe80::2', 'server')).toEqual([]);
  });

  it('what the table refuses gives nothing: other schemes, broken URLs, ports out of range, credentials, spaces, too long', () => {
    for (const bad of [
      '',
      'ftp://x',
      'https:host',
      'https:///host',
      'http:80',
      'https://user:pw@host',
      'https://host:0',
      'https://host:65536',
      'https://host:99999',
      'host:0',
      'host:65536',
      'host:123456',
      'db one',
      ' db',
      'host:',
      `https://${'a'.repeat(2050)}`,
    ]) {
      expect(addressesOf(bad, 'postgres'), bad).toEqual([]);
    }
    // one bad item of a list does not take the good ones with it
    expect(addressesOf('db:0,db2', 'postgres')).toEqual([{ host: 'db2', port: 5432 }]);
    expect(addressesOf('https://host:65535', 'http')).toEqual([{ host: 'host', port: 65535 }]);
    expect(addressesOf('host:1', 'http')).toEqual([{ host: 'host', port: 1 }]);
  });
});

describe('services at a discovered address (T-401)', () => {
  const addresses = [
    { serviceId: 's-api', type: 'http', baseUrl: 'http://10.0.0.7:8080' },
    { serviceId: 's-api', type: 'http', baseUrl: 'https://api.example.com' },
    { serviceId: 's-db', type: 'postgres', baseUrl: '10.0.0.5' },
    { serviceId: 's-cache', type: 'redis', baseUrl: '10.0.0.6:6380' },
    { serviceId: 's-web', type: 'http', baseUrl: 'https://web.example.com' },
  ];

  it('matches host AND port, any environment of a service, each service once, sorted', () => {
    expect(
      matchedServices(
        [
          { host: '10.0.0.5', port: 5432 },
          { host: '10.0.0.7', port: 8080 },
          { host: 'API.example.com', port: 443 },
          { host: '10.0.0.6', port: 6379 },
        ],
        addresses,
      ),
    ).toEqual(['s-api', 's-db']);
  });

  it('the same host on another port, or the same port on another host, is no match; no discoveries, no matches', () => {
    expect(matchedServices([{ host: '10.0.0.5', port: 5433 }], addresses)).toEqual([]);
    expect(matchedServices([{ host: '10.0.0.4', port: 5432 }], addresses)).toEqual([]);
    expect(matchedServices([], addresses)).toEqual([]);
    expect(matchedServices([{ host: '10.0.0.5', port: 5432 }], [])).toEqual([]);
  });
});

describe('the edges to write (T-401)', () => {
  it('every pair from × matched, ordered, never a service to itself', () => {
    expect(newTrafficEdges({ from: ['b', 'a'], matched: ['c', 'a', 'b'], known: new Set(), max: 10 })).toEqual({
      edges: [
        { from: 'a', to: 'b' },
        { from: 'a', to: 'c' },
        { from: 'b', to: 'a' },
        { from: 'b', to: 'c' },
      ],
      more: false,
    });
    expect(newTrafficEdges({ from: ['a'], matched: ['a'], known: new Set(), max: 10 })).toEqual({ edges: [], more: false });
  });

  it('a known pair (an edge of any state, or one suggested before) is left out; repeats are merged', () => {
    expect(newTrafficEdges({ from: ['a', 'a'], matched: ['b', 'c', 'c'], known: new Set([edgeKey('a', 'b')]), max: 10 })).toEqual({
      edges: [{ from: 'a', to: 'c' }],
      more: false,
    });
    expect(newTrafficEdges({ from: ['a'], matched: ['b'], known: new Set([edgeKey('a', 'b')]), max: 10 })).toEqual({ edges: [], more: false });
    // the reverse pair is another edge
    expect(newTrafficEdges({ from: ['b'], matched: ['a'], known: new Set([edgeKey('a', 'b')]), max: 10 }).edges).toEqual([{ from: 'b', to: 'a' }]);
  });

  it('at most max: exactly max is not "more"; one over is; the next call with the written ones known goes on', () => {
    const from = ['f'];
    const matched = Array.from({ length: 5 }, (_, i) => `t${String(i)}`);
    expect(newTrafficEdges({ from, matched, known: new Set(), max: 5 })).toMatchObject({ more: false });
    const first = newTrafficEdges({ from, matched, known: new Set(), max: 3 });
    expect(first.edges.map((e) => e.to)).toEqual(['t0', 't1', 't2']);
    expect(first.more).toBe(true);
    const next = newTrafficEdges({ from, matched, known: new Set(first.edges.map((e) => edgeKey(e.from, e.to))), max: 3 });
    expect(next).toEqual({ edges: [{ from: 'f', to: 't3' }, { from: 'f', to: 't4' }], more: false });
    expect(newTrafficEdges({ from, matched, known: new Set(), max: 0 })).toEqual({ edges: [], more: true });
    expect(MAX_TRAFFIC_EDGES_PER_DISCOVERY).toBe(100);
  });

  it('a max that is not a count is refused, never treated as unbounded', () => {
    for (const max of [Number.NaN, -1, 1.5, Number.POSITIVE_INFINITY]) {
      expect(() => newTrafficEdges({ from: ['a'], matched: ['b'], known: new Set(), max })).toThrow(RangeError);
    }
  });
});

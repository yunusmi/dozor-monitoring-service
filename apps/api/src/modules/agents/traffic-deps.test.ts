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

describe('the edges to write and the pairs to remember (T-401)', () => {
  const none = (): { remembered: Set<string>; existing: Set<string>; confirmed: Set<string> } => ({ remembered: new Set(), existing: new Set(), confirmed: new Set() });
  const keys = (...pairs: [string, string][]): Set<string> => new Set(pairs.map(([f, t]) => edgeKey(f, t)));

  it('every pair from × matched, ordered, never a service to itself', () => {
    expect(newTrafficEdges({ from: ['b', 'a'], matched: ['c', 'a', 'b'], known: none(), max: 10 })).toEqual({
      edges: [
        { from: 'a', to: 'b' },
        { from: 'a', to: 'c' },
        { from: 'b', to: 'a' },
        { from: 'b', to: 'c' },
      ],
      noted: [],
      more: false,
    });
    expect(newTrafficEdges({ from: ['a'], matched: ['a'], known: none(), max: 10 })).toEqual({ edges: [], noted: [], more: false });
  });

  it('a remembered pair: nothing at all, whatever the edge is now; repeats are merged', () => {
    const known = { ...none(), remembered: keys(['a', 'b']) };
    expect(newTrafficEdges({ from: ['a', 'a'], matched: ['b', 'c', 'c'], known, max: 10 })).toEqual({ edges: [{ from: 'a', to: 'c' }], noted: [], more: false });
    const alsoThere = { ...none(), remembered: keys(['a', 'b']), existing: keys(['a', 'b']), confirmed: keys(['a', 'b']) };
    expect(newTrafficEdges({ from: ['a'], matched: ['b'], known: alsoThere, max: 10 })).toEqual({ edges: [], noted: [], more: false });
  });

  it('an existing edge without memory (manual, confirmed or not): not written, only noted, so its removal is never undone', () => {
    const known = { ...none(), existing: keys(['a', 'b'], ['a', 'c']), confirmed: keys(['a', 'b']) };
    expect(newTrafficEdges({ from: ['a'], matched: ['b', 'c', 'd'], known, max: 10 })).toEqual({
      edges: [{ from: 'a', to: 'd' }],
      noted: [
        { from: 'a', to: 'b' },
        { from: 'a', to: 'c' },
      ],
      more: false,
    });
  });

  it('the reverse edge counts (B->A manual or confirmed): A->B is skipped; an unconfirmed reverse edge does not stop it', () => {
    const counted = { ...none(), existing: keys(['b', 'a']), confirmed: keys(['b', 'a']) };
    expect(newTrafficEdges({ from: ['a'], matched: ['b'], known: counted, max: 10 })).toEqual({ edges: [], noted: [], more: false });
    const unconfirmed = { ...none(), existing: keys(['b', 'a']) };
    expect(newTrafficEdges({ from: ['a'], matched: ['b'], known: unconfirmed, max: 10 }).edges).toEqual([{ from: 'a', to: 'b' }]);
    // a confirmed edge of another pair is no reason
    const other = { ...none(), existing: keys(['b', 'c']), confirmed: keys(['b', 'c']) };
    expect(newTrafficEdges({ from: ['a'], matched: ['b'], known: other, max: 10 }).edges).toEqual([{ from: 'a', to: 'b' }]);
  });

  it('at most max pairs, edges and notes together: exactly max is not "more"; one over is; the next call goes on', () => {
    const from = ['f'];
    const matched = Array.from({ length: 5 }, (_, i) => `t${String(i)}`);
    expect(newTrafficEdges({ from, matched, known: none(), max: 5 })).toMatchObject({ more: false });
    const known = { ...none(), existing: keys(['f', 't0']) };
    const first = newTrafficEdges({ from, matched, known, max: 3 });
    expect(first).toEqual({ edges: [{ from: 'f', to: 't1' }, { from: 'f', to: 't2' }], noted: [{ from: 'f', to: 't0' }], more: true });
    const remembered = new Set([...first.edges, ...first.noted].map((e) => edgeKey(e.from, e.to)));
    const next = newTrafficEdges({ from, matched, known: { ...known, remembered }, max: 3 });
    expect(next).toEqual({ edges: [{ from: 'f', to: 't3' }, { from: 'f', to: 't4' }], noted: [], more: false });
    expect(newTrafficEdges({ from, matched, known: none(), max: 0 })).toEqual({ edges: [], noted: [], more: true });
    expect(MAX_TRAFFIC_EDGES_PER_DISCOVERY).toBe(100);
  });

  it('a max that is not a count is refused, never treated as unbounded', () => {
    for (const max of [Number.NaN, -1, 1.5, Number.POSITIVE_INFINITY]) {
      expect(() => newTrafficEdges({ from: ['a'], matched: ['b'], known: none(), max })).toThrow(RangeError);
    }
  });
});

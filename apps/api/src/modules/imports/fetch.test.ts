// The fetch of a URL import against a local server: the policy decides every address (a fake DNS names it), redirects are refused,
// the body is bounded, the time-out holds, and a refused address looks like an unknown one.
import { createServer, type IncomingHttpHeaders, type Server } from 'node:http';
import { createServer as createHttpsServer, type Server as HttpsServer } from 'node:https';
import { createNetworkPolicy, type DnsQuery, nodeDialer, systemClock } from '@dozor/checkers/cloud';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { cloudPolicy, type ProbeTools } from '../checks/probe.ts';
import { checkedUrl, FETCH_SCHEMES, FetchError, FetchProgress, fetchText, type FetchSettings } from './fetch.ts';
import { type Json, FormatError } from './json.ts';
import { fetchPagerDuty } from './pagerduty.ts';
import { makeTlsMaterial } from './tls.test-support.ts';

const DNS: Record<string, readonly string[]> = {
  'local.test': ['127.0.0.1'],
  'rebind.test': ['127.0.0.1', '10.0.0.1'],
  'meta.test': ['169.254.169.254'],
  'other.test': ['127.0.0.1'],
};
const dns = {
  query: (q: DnsQuery): Promise<readonly string[]> => {
    const answer = q.type === 'A' ? DNS[q.name] : undefined;
    return answer === undefined ? Promise.reject(Object.assign(new Error('nx'), { code: 'ENOTFOUND' })) : Promise.resolve(answer);
  },
};
const loopbackOnly: ProbeTools = { dns, dialer: nodeDialer, clock: systemClock, policy: createNetworkPolicy({ addresses: { kind: 'allow_list', cidrs: ['127.0.0.0/8'] }, denyCidrs: [], ports: 'any' }), families: [4] };
const cloud: ProbeTools = { ...loopbackOnly, policy: cloudPolicy() };
const settings = (extra: Partial<FetchSettings> = {}): FetchSettings => ({ tools: loopbackOnly, schemes: ['http:'], requestTimeoutMs: 2_000, maxBytes: 1_000, ...extra });

let server: Server;
let port: number;
const seen: { path: string; headers: IncomingHttpHeaders }[] = [];

beforeAll(async () => {
  server = createServer((req, res) => {
    seen.push({ path: req.url ?? '', headers: req.headers });
    switch (req.url) {
      case '/ok':
        res.end('{"a":1}');
        return;
      case '/redirect':
        res.writeHead(302, { location: '/ok' }).end();
        return;
      case '/denied':
        res.writeHead(401).end('nope');
        return;
      case '/broken':
        res.writeHead(500).end('internal details');
        return;
      case '/big':
        res.end('x'.repeat(5_000));
        return;
      case '/gzip':
        res.writeHead(200, { 'content-encoding': 'gzip' }).end('zz');
        return;
      case '/slow':
        return; // never answers
      case '/slow-body':
        res.writeHead(200).flushHeaders();
        res.write('{"a":');
        return; // answers, then never ends the body
      default:
        res.writeHead(404).end();
    }
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const address = server.address();
  if (address === null || typeof address === 'string') throw new Error('no port');
  port = address.port;
});

afterAll(async () => {
  server.closeAllConnections();
  await new Promise<void>((resolve) => server.close(() => resolve()));
});

const failure = async (promise: Promise<unknown>): Promise<string> => {
  try {
    await promise;
    return 'ok';
  } catch (error) {
    if (error instanceof FetchError) return error.status === null ? error.failure : `${error.failure} ${String(error.status)}`;
    throw error;
  }
};
const get = (path: string, extra: Partial<FetchSettings> = {}, host = 'local.test', headers: Record<string, string> = {}, progress?: FetchProgress): Promise<string> =>
  fetchText(settings(extra), { url: `http://${host}:${String(port)}${path}`, headers }, new AbortController().signal, progress);

describe('fetch of a URL import', () => {
  it('reads a 2xx body; the headers go to the checked address with the host of the URL', async () => {
    expect(await get('/ok', {}, 'local.test', { authorization: 'Bearer t0ken' })).toBe('{"a":1}');
    const last = seen.at(-1);
    expect(last?.headers['authorization']).toBe('Bearer t0ken');
    expect(last?.headers['host']).toBe(`local.test:${String(port)}`);
    expect(last?.headers['accept-encoding']).toBe('identity');
  });

  it('a forbidden address, a DNS answer with one forbidden address, metadata, an unknown name and an IP literal are one failure', async () => {
    const before = seen.length;
    expect(await failure(get('/ok', { tools: cloud }))).toBe('unreachable');
    expect(await failure(get('/ok', {}, 'rebind.test'))).toBe('unreachable');
    expect(await failure(get('/ok', { tools: cloud }, 'meta.test'))).toBe('unreachable');
    expect(await failure(get('/ok', {}, 'nowhere.test'))).toBe('unreachable');
    expect(await failure(get('/ok', { tools: cloud }, '127.0.0.1'))).toBe('unreachable');
    expect(await failure(get('/ok', { tools: cloud }, '[::1]'))).toBe('unreachable');
    expect(await failure(get('/ok', { tools: cloud }, '[::ffff:127.0.0.1]'))).toBe('unreachable');
    expect(await failure(get('/ok', { tools: cloud }, '[::ffff:7f00:1]'))).toBe('unreachable');
    expect(seen.length).toBe(before);
  });

  it('never follows a redirect; tells a refused token and another status apart without the body', async () => {
    const before = seen.length;
    expect(await failure(get('/redirect'))).toBe('redirect 302');
    expect(seen.slice(before).map((s) => s.path)).toEqual(['/redirect']);
    expect(await failure(get('/denied'))).toBe('refused_token 401');
    const broken = await get('/broken').catch((error: unknown) => error);
    expect(broken).toBeInstanceOf(FetchError);
    expect(broken instanceof Error ? broken.message : '').not.toContain('internal');
  });

  it('bounds the body, refuses a compressed one, and stops at its time-out', async () => {
    expect(await failure(get('/big'))).toBe('too_large');
    expect(await get('/big', { maxBytes: 5_000 })).toHaveLength(5_000);
    expect(await failure(get('/gzip'))).toBe('encoding');
    const start = Date.now();
    expect(await failure(get('/slow', { requestTimeoutMs: 300 }))).toBe('timeout');
    expect(Date.now() - start).toBeLessThan(2_000);
  });

  it('marks the progress when the source answers at all (any status, a body cut by the time-out), never for a silent or refused one', async () => {
    const silent = new FetchProgress();
    expect(await failure(get('/slow', { requestTimeoutMs: 300 }, 'local.test', {}, silent))).toBe('timeout');
    expect(silent.answered).toBe(false);
    const refused = new FetchProgress();
    expect(await failure(get('/ok', { tools: cloud }, 'local.test', {}, refused))).toBe('unreachable');
    expect(await failure(get('/ok', {}, 'nowhere.test', {}, refused))).toBe('unreachable');
    expect(refused.answered).toBe(false);
    const slowBody = new FetchProgress();
    expect(await failure(get('/slow-body', { requestTimeoutMs: 300 }, 'local.test', {}, slowBody))).toBe('timeout');
    expect(slowBody.answered).toBe(true);
    const denied = new FetchProgress();
    expect(await failure(get('/denied', {}, 'local.test', {}, denied))).toBe('refused_token 401');
    expect(denied.answered).toBe(true);
    const ok = new FetchProgress();
    expect(await get('/ok', {}, 'local.test', {}, ok)).toBe('{"a":1}');
    expect(ok.answered).toBe(true);
  });

  it('production takes https only and no credentials in the URL', () => {
    expect(FETCH_SCHEMES).toEqual(['https:']);
    expect(() => checkedUrl('http://grafana.example.com', FETCH_SCHEMES)).toThrow(FetchError);
    expect(() => checkedUrl('https://u:p@grafana.example.com', FETCH_SCHEMES)).toThrow(FetchError);
    expect(() => checkedUrl('not a url', FETCH_SCHEMES)).toThrow(FetchError);
    expect(checkedUrl('https://grafana.example.com:8443/sub', FETCH_SCHEMES).port).toBe(8443);
  });
});

describe('https fetch', () => {
  // A certificate for local.test only, trusted through `ca`: the name of the URL is checked against it (servername), not the IP.
  const material = makeTlsMaterial({ commonName: 'local.test', altNames: [{ dns: 'local.test' }] });
  let tls: HttpsServer;
  let tlsPort: number;
  const tlsSeen: string[] = [];

  beforeAll(async () => {
    tls = createHttpsServer({ key: material.key, cert: material.cert }, (req, res) => {
      tlsSeen.push(req.headers.host ?? '');
      res.end('{"tls":true}');
    });
    await new Promise<void>((resolve) => tls.listen(0, '127.0.0.1', resolve));
    const address = tls.address();
    if (address === null || typeof address === 'string') throw new Error('no port');
    tlsPort = address.port;
  });

  afterAll(async () => {
    tls.closeAllConnections();
    await new Promise<void>((resolve) => tls.close(() => resolve()));
  });

  const getTls = (host: string, ca: readonly string[] | undefined): Promise<string> =>
    fetchText(settings({ schemes: ['https:'], ...(ca === undefined ? {} : { ca }) }), { url: `https://${host}:${String(tlsPort)}/ok`, headers: {} }, new AbortController().signal);

  it('reads over TLS when the certificate names the host of the URL', async () => {
    expect(await getTls('local.test', [material.cert])).toBe('{"tls":true}');
    expect(tlsSeen.at(-1)).toBe(`local.test:${String(tlsPort)}`);
  });

  it('refuses a certificate of another name, and one nobody vouches for, as an unreachable address', async () => {
    const before = tlsSeen.length;
    expect(await failure(getTls('other.test', [material.cert]))).toBe('unreachable');
    expect(await failure(getTls('local.test', undefined))).toBe('unreachable');
    expect(tlsSeen.length).toBe(before);
  });
});

describe('PagerDuty pages', () => {
  it('follows `more` page by page, reads every schedule by its id, and refuses an id that is not one', async () => {
    const asked: string[] = [];
    const pages: Record<string, Json> = {
      '/services?limit=100&offset=0': { services: [{ id: 'S1' }], more: true },
      '/services?limit=100&offset=100': { services: [{ id: 'S2' }], more: false },
      '/escalation_policies?limit=100&offset=0': { escalation_policies: [], more: false },
      '/users?limit=100&offset=0': { users: [{ id: 'U1', email: 'a@example.com' }] },
      '/schedules?limit=100&offset=0': { schedules: [{ id: 'SC1' }] },
      '/schedules/SC1': { schedule: { id: 'SC1', schedule_layers: [] } },
    };
    const fake = (path: string, headers: Readonly<Record<string, string>>): Promise<Json> => {
      asked.push(path);
      expect(headers['authorization']).toBe('Token token=k');
      return Promise.resolve(pages[path] ?? null);
    };
    const [doc] = await fetchPagerDuty(fake, 'k');
    expect(doc).toEqual({ services: [{ id: 'S1' }, { id: 'S2' }], escalation_policies: [], users: [{ id: 'U1', email: 'a@example.com' }], schedules: [{ id: 'SC1', schedule_layers: [] }] });
    expect(asked).toHaveLength(6);
    const hostile = (path: string): Promise<Json> => Promise.resolve(path.startsWith('/schedules?') ? { schedules: [{ id: '../users' }] } : { [path.slice(1, path.indexOf('?'))]: [] });
    await expect(fetchPagerDuty(hostile, 'k')).rejects.toBeInstanceOf(FormatError);
    const endless = (path: string): Promise<Json> => Promise.resolve({ [path.slice(1, path.indexOf('?'))]: [], more: true });
    await expect(fetchPagerDuty(endless, 'k')).rejects.toBeInstanceOf(FormatError);
  });
});

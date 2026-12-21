import type { HttpExpect } from '@dozor/core/checks';
import { type IncomingMessage, type ServerResponse, createServer } from 'node:http';
import { createServer as createTlsServer } from 'node:https';
import type { Socket } from 'node:net';
import { type TLSSocket, createServer as createRawTls } from 'node:tls';
import { brotliCompressSync, deflateSync, gzipSync } from 'node:zlib';
import { afterEach, describe, expect, it } from 'vitest';
import { addressFamilyIssues } from './connect.ts';
import { nodeDialer } from './dialer.ts';
import { type HttpCheckConfig, type HttpCheckOptions, type HttpCheckResult, type HttpResponseResult, runHttpCheck } from './http.ts';
import { NetworkPolicy, createNetworkPolicy } from './policy.ts';
import { makePki } from './testing/certs.ts';
import { CodeError, FakeDns, HTTP_OPTIONS, LOCAL, ManualClock, MapDialer, OTHER, PUBLIC, WWW, listen, listenRaw, makeEnv, openConnections, stopServers, countedSignal, waitFor } from './testing/fakes.ts';
import type { ProbeEnv } from './types.ts';
import { exchange } from './wire.ts';

const OPTIONS = HTTP_OPTIONS;

const FOLLOW: HttpCheckOptions = { ...OPTIONS, redirects: { mode: 'follow', max: 3, allowDowngrade: false } };

const CONFIG: HttpCheckConfig = { baseUrl: 'http://www.example.com', method: 'GET', path: '/health', headers: [], expect: { status: 200 } };

type Handler = (req: IncomingMessage, res: ServerResponse) => void;

const serve = (handler: Handler): Promise<number> => listen(createServer(handler));

const localEnv = (): ProbeEnv => makeEnv({ policy: createNetworkPolicy(LOCAL), dialer: nodeDialer });

// a check of a local server by its address, with the policy that allows exactly that
async function checkLocal(
  handler: Handler,
  config: Partial<HttpCheckConfig> = {},
  options: Partial<HttpCheckOptions> = {},
): Promise<HttpCheckResult> {
  const port = await serve(handler);
  return runHttpCheck(localEnv(), { ...CONFIG, baseUrl: `http://127.0.0.1:${port}`, ...config }, { ...OPTIONS, ...options });
}

function response(result: HttpCheckResult): HttpResponseResult {
  if (result.kind !== 'response') throw new Error(`no response: ${JSON.stringify(result)}`);
  return result;
}

const json =
  (body: unknown, status = 200): Handler =>
  (_req, res) => {
    res.writeHead(status, { 'content-type': 'application/json' }).end(JSON.stringify(body));
  };

// the public address WWW leads to `port`; every other dial is refused and recorded
function publicEnv(port: number, zone: ConstructorParameters<typeof FakeDns>[0] = { 'A www.example.com': [WWW] }, map: Record<string, number> = {}) {
  const dialer = new MapDialer({ [`${WWW}:80`]: port, ...map });
  const dns = new FakeDns(zone);
  return { dialer, dns, env: makeEnv({ dialer, dns }) };
}

afterEach(stopServers);

describe('answers and conditions', () => {
  it('all conditions hold', async () => {
    const result = response(
      await checkLocal(json({ status: 'ok', uptime: 7214 }), { expect: { status: 200, json_path: 'body.status', equals: 'ok', max_ms: 2500 } }),
    );
    expect(result).toMatchObject({ ok: true, error: null, status: 200, tlsVersion: null });
    expect(result.conditions.map((c) => [c.kind, c.ok])).toEqual([['status', true], ['json_path', true], ['max_ms', true]]);
    expect(result.body).toEqual({ state: 'complete', wireBytes: 29, preview: '{"status":"ok","uptime":7214}' });
  });

  it('the error texts of the specification', async () => {
    expect(await checkLocal(json({}, 503))).toMatchObject({ kind: 'response', ok: false, error: { text: 'HTTP 503' } });
    expect(await checkLocal(() => undefined, {}, { timeoutMs: 150 })).toMatchObject({
      kind: 'failed', ok: false, cause: 'timeout', error: { text: 'timeout 150 ms' }, conditions: [{ kind: 'status', ok: null }],
    });
    const closed = await listenRaw(() => undefined);
    await stopServers();
    expect(await runHttpCheck(localEnv(), { ...CONFIG, baseUrl: `http://127.0.0.1:${closed}` }, OPTIONS)).toMatchObject({
      kind: 'failed', ok: false, cause: 'network_error', code: 'ECONNREFUSED', error: { text: 'ECONNREFUSED' },
    });
  });

  it.each<readonly [string, HttpExpect, string]>([
    ['value', { status: 200, json_path: '$.status', equals: 'ok' }, 'checks.http.json_path_mismatch'],
    ['missing', { status: 200, json_path: '$.nothing', equals: 'ok' }, 'checks.http.json_path_missing'],
  ])('a wrong JSON %s', async (_name, expectation, key) => {
    const result = response(await checkLocal(json({ status: 'bad' }), { expect: expectation }));
    expect(result.ok).toBe(false);
    expect(result.error?.key).toBe(key);
  });

  it.each<readonly [string, Buffer | string]>([
    ['not JSON', '<html>'], ['empty', ''], ['cut', '{"status":"ok"'], ['very deep', '['.repeat(60_000)],
  ])('a body that is %s fails a JSON condition', async (_name, body) => {
    const result = response(await checkLocal((_req, res) => void res.end(body), { expect: { status: 200, json_path: '$.status', equals: 'ok' } }));
    expect(result).toMatchObject({ ok: false, error: { key: 'checks.http.body_not_json' } });
  });

  // The bounded pass of json.ts comes before JSON.parse: an answer built to make the parser slow is no JSON for the check.
  it.each<readonly [string, string]>([
    ['too many strings', `{"a":1,"l":[${'"1",'.repeat(100_000)}"1"]}`],
    ['a string that would be hashed by its length', `{"a":1,"${'k'.repeat(16_384)}":1}`],
    ['nested too deeply', `{"a":1,"l":${'['.repeat(600)}${']'.repeat(600)}}`],
  ])('JSON that is %s is no JSON', async (_name, text) => {
    const result = await checkLocal((_req, res) => void res.end(text), { expect: { status: 200, json_path: '$.a', equals: 1 } }, {
      body: { maxBytes: 2_000_000, maxDecodedBytes: 2_000_000, onExceeded: 'fail' },
    });
    expect(result).toMatchObject({ kind: 'response', ok: false, error: { key: 'checks.http.body_not_json' } });
  });

  it('keys that look like numbers or like members of an object are read as written', async () => {
    // as text: in an object literal __proto__ would set the prototype instead of a key
    const result = await checkLocal((_req, res) => void res.end('{"123":{"constructor":{"__proto__":"deep"}}}'), { expect: { status: 200, json_path: "$['123'].constructor['__proto__']", equals: 'deep' } });
    expect(response(result)).toMatchObject({ ok: true, conditions: [{ kind: 'status', ok: true }, { kind: 'json_path', ok: true, actual: '"deep"' }] });
  });

  it('the status is judged before the size: a proxy that answers 503 with a big page', async () => {
    const result = await checkLocal((_req, res) => void res.writeHead(503).end('<html>'.repeat(100_000)), {}, { body: { maxBytes: 1000, maxDecodedBytes: 1000, onExceeded: 'fail' } });
    expect(result).toMatchObject({ kind: 'response', ok: false, status: 503, error: { text: 'HTTP 503' }, body: { state: 'truncated' } });
  });

  it('a byte order mark is not an error', async () => {
    const result = await checkLocal((_req, res) => void res.end(Buffer.concat([Buffer.from([0xef, 0xbb, 0xbf]), Buffer.from('{"a":1}')])), {
      expect: { status: 200, json_path: '$.a', equals: 1 },
    });
    expect(response(result).ok).toBe(true);
  });

  it('sends the method, the path with the query and the headers; Host is the original name', async () => {
    const seen: IncomingMessage[] = [];
    const port = await serve((req, res) => {
      seen.push(req);
      res.end();
    });
    const { env } = publicEnv(port);
    await runHttpCheck(env, { ...CONFIG, method: 'POST', path: '/a/b?c=d', headers: [{ name: 'X-Mine', value: 'caf\xe9', secret: false }] }, OPTIONS);
    expect(seen[0]).toMatchObject({ method: 'POST', url: '/a/b?c=d' });
    expect(seen[0]?.headers).toMatchObject({ host: 'www.example.com', 'x-mine': 'caf\xe9', 'user-agent': 'DozorTest/1', connection: 'close', 'content-length': '0' });
  });

  it('the headers of the check win over the standard ones and are sent once', async () => {
    let raw: string[] = [];
    await checkLocal(
      (req, res) => {
        raw = req.rawHeaders.map((h) => h.toLowerCase());
        res.end();
      },
      { headers: [{ name: 'User-Agent', value: 'mine', secret: false }, { name: 'Accept-Encoding', value: 'identity', secret: false }] },
    );
    expect(raw.filter((h) => h === 'user-agent')).toHaveLength(1);
    expect(raw).toEqual(expect.arrayContaining(['mine', 'identity']));
    expect(raw).not.toContain('dozortest/1');
  });

  it.each(['HEAD', 'OPTIONS', 'DELETE'] as const)('%s', async (method) => {
    const result = response(await checkLocal((req, res) => void res.writeHead(200, { 'content-encoding': 'gzip', 'x-m': req.method ?? '' }).end(), { method }));
    expect(result).toMatchObject({ ok: true, body: { wireBytes: 0, preview: '' } });
  });
});

describe('configuration', () => {
  const refuse = async (config: object, options: object = {}) => {
    const { env, dialer, dns } = publicEnv(1);
    const result = await runHttpCheck(env, { ...CONFIG, ...config }, { ...OPTIONS, ...options });
    expect(dialer.dialled).toEqual([]);
    expect(dns.queries).toEqual([]);
    return result;
  };

  it.each<readonly [string, object, object, string]>([
    ['method', { method: 'CONNECT' }, {}, 'checks.config.method_invalid'],
    ['lower case method', { method: 'get' }, {}, 'checks.config.method_invalid'],
    ['method with CRLF', { method: 'GET / HTTP/1.1\r\nX: y' }, {}, 'checks.config.method_invalid'],
    ['Host override', { headers: [{ name: 'Host', value: 'a', secret: false }] }, {}, 'checks.config.header_forbidden'],
    ['header with CRLF', { headers: [{ name: 'a', value: 'b\r\nc: d', secret: false }] }, {}, 'checks.config.header_value_invalid'],
    ['expect missing', { expect: undefined }, {}, 'checks.config.expect_invalid'],
    ['status missing', { expect: {} }, {}, 'checks.config.expect_status_invalid'],
    ['status list without the rule', { expect: { status: [200] } }, {}, 'checks.config.expect_status_invalid'],
    ['timeout NaN', {}, { timeoutMs: Number.NaN }, 'checks.config.timeout_invalid'],
    ['timeout 0', {}, { timeoutMs: 0 }, 'checks.config.timeout_invalid'],
    ['timeout too long', {}, { timeoutMs: 600_001 }, 'checks.config.timeout_invalid'],
    ['timeout as text', {}, { timeoutMs: '5000' }, 'checks.config.timeout_invalid'],
    ['redirects', {}, { redirects: { mode: 'follow', max: 11, allowDowngrade: false } }, 'checks.config.redirects_invalid'],
    ['redirects NaN', {}, { redirects: { mode: 'follow', max: Number.NaN, allowDowngrade: false } }, 'checks.config.redirects_invalid'],
    ['redirects mode', {}, { redirects: { mode: 'all' } }, 'checks.config.redirects_invalid'],
    ['downgrade rule missing', {}, { redirects: { mode: 'follow', max: 1 } }, 'checks.config.redirects_invalid'],
    ['body limit', {}, { body: { ...OPTIONS.body, maxBytes: Number.POSITIVE_INFINITY } }, 'checks.config.body_limits_invalid'],
    ['decoded limit', {}, { body: { ...OPTIONS.body, maxDecodedBytes: 0 } }, 'checks.config.body_limits_invalid'],
    ['limit rule', {}, { body: { ...OPTIONS.body, onExceeded: undefined } }, 'checks.config.body_limits_invalid'],
    ['preview', {}, { previewMaxChars: 1e9 }, 'checks.config.preview_invalid'],
    ['latency', {}, { latencyEnds: undefined }, 'checks.config.latency_invalid'],
    ['user agent', {}, { userAgent: 'a\r\nb: c' }, 'checks.config.user_agent_invalid'],
    ['rules', {}, { rules: { ...OPTIONS.rules, maxMsBound: undefined } }, 'checks.config.rules_invalid'],
    ['header limit NaN', {}, { maxHeaderChars: Number.NaN }, 'checks.config.headers_too_long'],
    ['header limit', {}, { maxHeaderChars: 1e9 }, 'checks.config.header_limit_invalid'],
    ['TLS version', {}, { minTlsVersion: 'TLSv1' }, 'checks.config.tls_version_invalid'],
    ['URL rules', {}, { url: { via: 'anywhere' } }, 'checks.config.url_rules_invalid'],
  ])('%s', async (_name, config, options, issue) => {
    expect(await refuse(config, options)).toMatchObject({ kind: 'refused', ok: false, reason: 'config_invalid', hop: 0, error: { params: { issue } } });
  });

  it.each([
    ['https://user:pass@www.example.com', 'credentials_in_url'], ['ftp://www.example.com', 'scheme_forbidden'], ['http://a..b', 'url_invalid'], ['nonsense', 'url_invalid'],
  ])('%s: %s', async (baseUrl, reason) => {
    expect(await refuse({ baseUrl })).toMatchObject({ kind: 'refused', ok: false, reason, hop: 0 });
  });

  it('a wrong environment throws instead of checking without protection', async () => {
    const { env } = publicEnv(1);
    const lookalike = { allowsAddress: () => true, allowsPort: () => true };
    const broken: object[] = [
      { policy: undefined }, { policy: lookalike }, { policy: Object.assign(Object.create(null) as object, lookalike) }, { families: [] }, { families: [5] },
      { trust: { kind: 'custom', ca: [] } }, { trust: { kind: 'none' } }, { hideForbiddenNames: undefined },
    ];
    for (const part of broken) await expect(runHttpCheck({ ...env, ...part }, CONFIG, OPTIONS)).rejects.toThrow(RangeError);
    const bare = Object.create(NetworkPolicy.prototype) as NetworkPolicy;
    await expect(runHttpCheck({ ...env, policy: bare }, CONFIG, OPTIONS)).rejects.toThrow(RangeError);
    const proxied = new Proxy(env.policy, { get: () => () => true });
    await expect(runHttpCheck({ ...env, policy: proxied }, CONFIG, OPTIONS)).rejects.toThrow(RangeError);
  });

  it.each([
    ['text', 'no certificate here'], ['damaged', '-----BEGIN CERTIFICATE-----\nAAAA\n-----END CERTIFICATE-----'], ['not text', 42], ['a key', '-----BEGIN PRIVATE KEY-----\nAAAA\n-----END PRIVATE KEY-----'],
    ['one good and one damaged', `${makePki(Date.now()).root.cert}-----BEGIN CERTIFICATE-----\nAAAA\n-----END CERTIFICATE-----`],
  ])('an authority that cannot be read is a mistake of the configuration: %s', async (_name, ca) => {
    const { env, dialer } = publicEnv(1);
    const result = await runHttpCheck({ ...env, trust: { kind: 'custom', ca: [ca as string] } }, CONFIG, OPTIONS);
    expect(result).toMatchObject({ kind: 'refused', ok: false, reason: 'config_invalid', error: { params: { issue: 'checks.config.ca_invalid' } } });
    expect(dialer.dialled).toEqual([]);
  });
});

describe('SSRF guard', () => {
  it.each([
    'http://127.0.0.1', 'http://127.1', 'http://2130706433', 'http://0x7f000001', 'http://0177.0.0.1', 'http://0', 'http://10.0.0.1', 'http://192.168.1.1',
    'http://172.16.0.1', 'http://169.254.169.254', 'http://0xa9fea9fe', 'http://2852039166', 'http://100.64.0.1', 'http://168.63.129.16',
    'http://[::1]', 'http://[::]', 'http://[::ffff:127.0.0.1]', 'http://[::ffff:7f00:1]', 'http://[64:ff9b::7f00:1]', 'http://[2002:7f00:1::]',
    'http://[2001::1]', 'http://[fe80::1]', 'http://[fd00:ec2::254]', 'http://224.0.0.1', 'http://255.255.255.255', 'https://127.0.0.1',
  ])('%s is refused without a connection', async (baseUrl) => {
    const { env, dialer } = publicEnv(1);
    const result = await runHttpCheck(env, { ...CONFIG, baseUrl }, OPTIONS);
    expect(result).toMatchObject({ kind: 'refused', ok: false, reason: 'address_forbidden', hop: 0 });
    expect(dialer.dialled).toEqual([]);
  });

  it('a real local server is not reached under the public policy, and is under the explicit one', async () => {
    let hits = 0;
    const port = await serve((_req, res) => {
      hits += 1;
      res.end();
    });
    const config = { ...CONFIG, baseUrl: `http://127.0.0.1:${port}` };
    expect(await runHttpCheck(makeEnv({ dialer: nodeDialer }), config, OPTIONS)).toMatchObject({ kind: 'refused' });
    expect(hits).toBe(0);
    expect(await runHttpCheck(localEnv(), config, OPTIONS)).toMatchObject({ kind: 'response', ok: true });
    expect(hits).toBe(1);
  });

  it.each<readonly [string, Record<string, readonly string[] | string>]>([
    ['loopback', { 'A www.example.com': ['127.0.0.1'] }],
    ['metadata', { 'A www.example.com': ['169.254.169.254'] }],
    ['the second answer', { 'A www.example.com': [WWW, '10.0.0.1'] }],
    ['the first answer', { 'A www.example.com': ['10.0.0.1', WWW] }],
    ['the other family', { 'A www.example.com': [WWW], 'AAAA www.example.com': ['::1'] }],
    ['a mapped address', { 'A www.example.com': [WWW], 'AAAA www.example.com': ['::ffff:10.0.0.1'] }],
    ['a zone id', { 'A www.example.com': [WWW], 'AAAA www.example.com': ['fe80::1%eth0'] }],
    ['an unreadable answer', { 'A www.example.com': [WWW, 'gibberish'] }],
    ['a name as an answer', { 'A www.example.com': ['localhost'] }],
    ['too many answers', { 'A www.example.com': Array.from({ length: 65 }, () => WWW) }],
  ])('a name with a forbidden answer is refused as a whole: %s', async (_name, zone) => {
    const { env, dialer } = publicEnv(1, zone);
    const result = await runHttpCheck(env, CONFIG, OPTIONS);
    expect(result).toMatchObject({ kind: 'refused', ok: false, reason: 'address_forbidden' });
    expect(dialer.dialled).toEqual([]);
    // the refusal must not tell the inner address
    expect(JSON.stringify(result)).not.toMatch(/127\.0|169\.254|10\.0|::1|fe80/);
  });

  it('64 answers are still fine', async () => {
    const port = await serve((_req, res) => void res.end());
    const { env } = publicEnv(port, { 'A www.example.com': Array.from({ length: 64 }, () => WWW) });
    expect(await runHttpCheck(env, CONFIG, OPTIONS)).toMatchObject({ ok: true });
  });

  it('DNS rebinding: the address is resolved once and the checked one is dialled', async () => {
    const port = await serve((_req, res) => void res.end('public'));
    const { env, dialer, dns } = publicEnv(port, { 'A www.example.com': { sequence: [[WWW], ['127.0.0.1'], ['127.0.0.1']] } });
    expect(response(await runHttpCheck(env, CONFIG, OPTIONS)).body.preview).toBe('public');
    expect(dns.count('A', 'www.example.com')).toBe(1);
    expect(dialer.dialled).toEqual([`${WWW}:80`]);
    // the next check resolves again and is refused
    expect(await runHttpCheck(env, CONFIG, OPTIONS)).toMatchObject({ kind: 'refused', reason: 'address_forbidden' });
    expect(dialer.dialled).toHaveLength(1);
  });

  it('DNS rebinding between two hops: every hop is resolved and checked again', async () => {
    const port = await serve((_req, res) => void res.writeHead(302, { location: '/next' }).end());
    const { env, dialer } = publicEnv(port, { 'A www.example.com': { sequence: [[WWW], ['10.0.0.1']] } });
    expect(await runHttpCheck(env, CONFIG, FOLLOW)).toMatchObject({ kind: 'refused', reason: 'address_forbidden', hop: 1 });
    expect(dialer.dialled).toEqual([`${WWW}:80`]);
  });

  it.each([
    ['http://127.0.0.1/', 'address_forbidden'], ['http://169.254.169.254/latest/meta-data/', 'address_forbidden'], ['http://2130706433/', 'address_forbidden'],
    ['http://[::ffff:169.254.169.254]/', 'address_forbidden'], ['//10.0.0.1/', 'address_forbidden'], ['http://inner.example.com/', 'address_forbidden'],
    ['file:///etc/passwd', 'scheme_forbidden'], ['gopher://example.com/', 'scheme_forbidden'], ['http://u:p@www.example.com/', 'credentials_in_url'],
    ['http://www.example.com:22/', 'port_forbidden'], ['http://a..b/', 'host_invalid'],
  ])('a redirect to %s is refused', async (location, reason) => {
    const port = await serve((_req, res) => void res.writeHead(302, { location }).end());
    const { env, dialer } = publicEnv(port, { 'A www.example.com': [WWW], 'A inner.example.com': ['10.0.0.7'] });
    const policy = createNetworkPolicy({ ...PUBLIC, ports: [80, 443] });
    const result = await runHttpCheck({ ...env, policy }, CONFIG, FOLLOW);
    expect(result).toMatchObject({ kind: 'refused', ok: false, reason, hop: 1 });
    expect(dialer.dialled).toEqual([`${WWW}:80`]);
  });

  it('a private address behind several public redirects is refused too', async () => {
    const port = await serve((req, res) => {
      const next = req.url === '/health' ? '/1' : req.url === '/1' ? '/2' : 'http://192.168.0.1/';
      res.writeHead(307, { location: next }).end();
    });
    const { env, dialer } = publicEnv(port);
    expect(await runHttpCheck(env, CONFIG, FOLLOW)).toMatchObject({ kind: 'refused', hop: 3 });
    expect(dialer.dialled).toHaveLength(3);
  });

  it('the port policy is asked before the resolver', async () => {
    const { env, dns } = publicEnv(1);
    const policy = createNetworkPolicy({ ...PUBLIC, ports: [443] });
    expect(await runHttpCheck({ ...env, policy }, CONFIG, OPTIONS)).toMatchObject({ kind: 'refused', reason: 'port_forbidden' });
    expect(dns.queries).toEqual([]);
  });

  it('the real dialer does not resolve names and checks its peer', async () => {
    const port = await serve((_req, res) => void res.end());
    const dial = (address: string) => nodeDialer.dial({ address, family: 4, port, signal: new AbortController().signal });
    await expect(dial('localhost')).rejects.toMatchObject({ code: 'ERR_SECOND_RESOLUTION' });
    (await dial('127.0.0.1')).destroy();
    // 0.0.0.0 connects to 127.0.0.1 on some systems and fails on others, but is never accepted
    await expect(dial('0.0.0.0')).rejects.toThrow();
  });

  it('never opens a second connection by itself', async () => {
    const port = await listenRaw((socket) => void socket.end());
    const { env, dialer } = publicEnv(port);
    const result = await runHttpCheck(env, CONFIG, OPTIONS);
    expect(result).toMatchObject({ kind: 'failed', cause: 'network_error', code: 'ECONNRESET' });
    expect(dialer.dialled).toHaveLength(1);
  });

  it('connections are not reused between checks', async () => {
    let connections = 0;
    const server = createServer((_req, res) => void res.end());
    server.on('connection', () => (connections += 1));
    const port = await listen(server);
    const { env } = publicEnv(port);
    for (let i = 0; i < 3; i += 1) await runHttpCheck(env, CONFIG, OPTIONS);
    expect(connections).toBe(3);
    await waitFor(() => openConnections() === 0, 'all connections closed');
  });
});

describe('choosing an address', () => {
  it('goes on to the next address and reports the first error if none works', async () => {
    const port = await serve((_req, res) => void res.end());
    const good = publicEnv(port, { 'A www.example.com': [OTHER, WWW] });
    expect(await runHttpCheck(good.env, CONFIG, OPTIONS)).toMatchObject({ ok: true });
    expect(good.dialer.dialled).toEqual([`${OTHER}:80`, `${WWW}:80`]);
    const bad = publicEnv(port, { 'A www.example.com': [OTHER], 'AAAA www.example.com': ['2606:4700:4700::1111'] });
    expect(await runHttpCheck(bad.env, CONFIG, OPTIONS)).toMatchObject({ kind: 'failed', code: 'ECONNREFUSED' });
  });

  // Every address fails with its own code ('silent': no answer, the attempt ends by its share of the time).
  async function failing(codes: readonly string[]) {
    const addresses = codes.map((_, i) => `8.8.8.${i + 1}`);
    const { env } = publicEnv(1, { 'A www.example.com': addresses });
    const dial = (target: { readonly address: string }): Promise<never> => {
      const code = codes[addresses.indexOf(target.address)] ?? 'EINVAL';
      return code === 'silent' ? new Promise<never>(() => undefined) : Promise.reject(new CodeError(code));
    };
    return runHttpCheck({ ...env, dialer: { dial } }, CONFIG, { ...OPTIONS, timeoutMs: 400 });
  }

  it.each<readonly [readonly string[], string, boolean]>([
    // a fault of the probe on one address does not hide a target that is down on another, in either order
    [['EADDRNOTAVAIL', 'ECONNREFUSED'], 'ECONNREFUSED', true],
    [['ECONNREFUSED', 'EADDRNOTAVAIL'], 'ECONNREFUSED', true],
    [['ENETDOWN', 'EACCES', 'ECONNRESET'], 'ECONNRESET', true],
    [['EPERM', 'EHOSTUNREACH', 'ECONNREFUSED'], 'EHOSTUNREACH', true],
    [['silent', 'EADDRNOTAVAIL'], 'ETIMEDOUT', true],
    [['EADDRNOTAVAIL', 'E_SOMETHING_NEW'], 'E_SOMETHING_NEW', true],
    // only when every attempt failed as a fault of the probe, the first of them
    [['EADDRNOTAVAIL', 'ENETDOWN'], 'EADDRNOTAVAIL', false],
    [['EACCES'], 'EACCES', false],
  ])('attempts failing with %j: %s, judges the target %s', async (codes, code, target) => {
    expect(await failing(codes)).toMatchObject({ kind: 'failed', cause: 'network_error', code, judgesTarget: target });
  });

  it('a silent address leaves time for the next one', async () => {
    const port = await serve((_req, res) => void res.end());
    const { env, dialer } = publicEnv(port, { 'A www.example.com': [OTHER, WWW] });
    const silent = { dial: (t: Parameters<typeof dialer.dial>[0]) => (t.address === OTHER ? new Promise<never>(() => undefined) : dialer.dial(t)) };
    expect(await runHttpCheck({ ...env, dialer: silent }, CONFIG, { ...OPTIONS, timeoutMs: 600 })).toMatchObject({ ok: true });
  });

  it('tries four addresses at most', async () => {
    const many = Array.from({ length: 10 }, (_, i) => `8.8.8.${i + 1}`);
    const { env, dialer } = publicEnv(1, { 'A www.example.com': many });
    await runHttpCheck(env, CONFIG, OPTIONS);
    expect(dialer.dialled).toEqual(many.slice(0, 4).map((a) => `${a}:80`));
  });

  it('uses only the families of the probe, in their order', async () => {
    const zone = { 'A www.example.com': [WWW], 'AAAA www.example.com': ['2606:4700:4700::1111'] };
    const dialledWith = async (families: readonly (4 | 6)[]) => {
      const { env, dialer } = publicEnv(1, zone, { [`${WWW}:80`]: 1 });
      await runHttpCheck({ ...env, families }, CONFIG, { ...OPTIONS, timeoutMs: 2000 });
      return dialer.dialled;
    };
    expect(await dialledWith([6])).toEqual(['2606:4700:4700::1111:80']);
    expect((await dialledWith([6, 4]))[0]).toBe('2606:4700:4700::1111:80');
    expect((await dialledWith([4, 6]))[0]).toBe(`${WWW}:80`);
  });

  // An address of a family the probe cannot dial would give no_data forever: it is a mistake of the configuration.
  it.each<readonly [string, readonly (4 | 6)[]]>([
    [`http://${WWW}`, [6]],
    ['http://[2606:4700:4700::1111]', [4]],
  ])('%s on a probe with the families %j is refused, without a connection', async (baseUrl, families) => {
    const { env, dialer } = publicEnv(1);
    const result = await runHttpCheck({ ...env, families }, { ...CONFIG, baseUrl }, OPTIONS);
    expect(result).toMatchObject({ kind: 'refused', reason: 'config_invalid', error: { params: { issue: 'checks.config.address_family_unavailable' } } });
    expect(dialer.dialled).toEqual([]);
    // the same answer when the check is saved, if the families of its probes are known then
    expect(addressFamilyIssues(new URL(baseUrl).hostname, families)).toEqual([{ key: 'checks.config.address_family_unavailable', params: {} }]);
  });

  it('a forbidden address is refused as forbidden first, a name is not judged by its family when it is saved', () => {
    expect(addressFamilyIssues('www.example.com', [6])).toEqual([]);
    expect(addressFamilyIssues(WWW, [4, 6])).toEqual([]);
    expect(addressFamilyIssues('[::1]', [6])).toEqual([]);
  });

  it.each([
    ['ENOTFOUND', { 'A www.example.com': 'ENOTFOUND', 'AAAA www.example.com': 'ENOTFOUND' }],
    ['ENODATA', { 'A www.example.com': 'ENODATA', 'AAAA www.example.com': 'ENODATA' }],
    ['ENODATA', { 'A www.example.com': [], 'AAAA www.example.com': [] }],
    ['ESERVFAIL', { 'A www.example.com': 'ESERVFAIL', 'AAAA www.example.com': 'ENODATA' }],
    ['ESERVFAIL', { 'A www.example.com': 'ENODATA', 'AAAA www.example.com': 'ESERVFAIL' }],
  ])('%s when nothing resolves', async (code, zone) => {
    const { env } = publicEnv(1, zone);
    expect(await runHttpCheck(env, CONFIG, OPTIONS)).toMatchObject({ kind: 'failed', code, error: { text: code } });
  });

  it('one failing family does not hide the other', async () => {
    const port = await serve((_req, res) => void res.end());
    const { env } = publicEnv(port, { 'A www.example.com': [WWW], 'AAAA www.example.com': 'ESERVFAIL' });
    expect(await runHttpCheck(env, CONFIG, OPTIONS)).toMatchObject({ ok: true });
  });

  it('a family that will not be dialled is not asked', async () => {
    const port = await serve((_req, res) => void res.end());
    const { env, dns } = publicEnv(port, { 'A www.example.com': [WWW], 'AAAA www.example.com': ['::1'] });
    expect(await runHttpCheck({ ...env, families: [4] }, CONFIG, OPTIONS)).toMatchObject({ ok: true });
    expect(dns.queries.map((q) => q.type)).toEqual(['A']);
  });

  // The other family never answers. The clock of the check does not move, so only the resolution delay can end the wait.
  async function silentFamily(silent: 'A' | 'AAAA') {
    const clock = new ManualClock();
    const port = await serve((_req, res) => void res.end('ok'));
    const signals: AbortSignal[] = [];
    const address = silent === 'A' ? '2606:4700:4700::1111' : WWW;
    const { env, dialer } = publicEnv(port, {}, { [`${address}:80`]: port });
    const dns = {
      query: (q: { readonly type: string; readonly signal: AbortSignal }) => {
        signals.push(q.signal);
        return q.type === silent ? new Promise<never>(() => undefined) : Promise.resolve([address]);
      },
    };
    const before = clock.now;
    const running = runHttpCheck({ ...env, clock, dns }, CONFIG, OPTIONS);
    await waitFor(() => clock.pendingTimers === 2, 'the resolution delay is running');
    expect(dialer.dialled).toEqual([]);
    clock.advance(49);
    await new Promise((resolve) => setImmediate(resolve));
    expect(dialer.dialled).toEqual([]);
    clock.advance(1);
    const result = await running;
    return { result, elapsed: clock.now - before, dialled: dialer.dialled, pending: clock.pendingTimers, aborted: signals.every((signal) => signal.aborted) };
  }

  it.each(['A', 'AAAA'] as const)('a silent %s does not use up the deadline', async (silent) => {
    const { result, elapsed, dialled, pending, aborted } = await silentFamily(silent);
    expect(result).toMatchObject({ kind: 'response', ok: true, phases: { dns: 50 } });
    expect(elapsed).toBe(50);
    expect(dialled).toEqual([silent === 'A' ? '2606:4700:4700::1111:80' : `${WWW}:80`]);
    expect(pending).toBe(0);
    // the query nobody waits for any more is stopped
    expect(aborted).toBe(true);
  });

  it('an answer of the other family before the resolution delay has passed (the clock stands still) is checked too', async () => {
    const { env, dialer } = publicEnv(1);
    const dns = {
      query: (q: { readonly type: string }) =>
        q.type === 'A' ? Promise.resolve([WWW]) : new Promise<readonly string[]>((resolve) => setImmediate(() => resolve(['10.0.0.1']))),
    };
    expect(await runHttpCheck({ ...env, dns, clock: new ManualClock() }, CONFIG, OPTIONS)).toMatchObject({ kind: 'refused', reason: 'address_forbidden' });
    expect(dialer.dialled).toEqual([]);
  });

  it('two failing families are waited for, a timeout of the resolver is a timeout', async () => {
    const { env } = publicEnv(1, { 'A www.example.com': 'ENODATA', 'AAAA www.example.com': 'ETIMEOUT' });
    expect(await runHttpCheck(env, CONFIG, OPTIONS)).toMatchObject({ kind: 'failed', cause: 'timeout', code: null, error: { text: 'timeout 3000 ms' } });
  });

  // The clock stands still, so equal phases here prove equal shape, not equal time. What the time could differ by is the
  // work done: the questions asked and the connections tried, which are compared as well.
  it('with hideForbiddenNames a forbidden name, an unknown one and one without records look the same', async () => {
    const zone = { 'A www.example.com': [WWW], 'A inner.example.com': ['10.0.0.1'], 'A empty.example.com': 'ENODATA', 'AAAA empty.example.com': 'ENODATA' };
    const results = [];
    const work = [];
    for (const name of ['inner', 'unknown', 'empty']) {
      const { env, dns, dialer } = publicEnv(1, zone);
      results.push(await runHttpCheck({ ...env, clock: new ManualClock(), hideForbiddenNames: true }, { ...CONFIG, baseUrl: `http://${name}.example.com` }, OPTIONS));
      work.push({ questions: dns.queries.map((q) => q.type), dialled: dialer.dialled.length });
    }
    expect(results[0]).toMatchObject({ kind: 'failed', code: 'ENOTFOUND', judgesTarget: true });
    expect(results[1]).toEqual(results[0]);
    expect(results[2]).toEqual(results[0]);
    expect(work).toEqual([0, 1, 2].map(() => ({ questions: ['A', 'AAAA'], dialled: 0 })));
    const shown = publicEnv(1, zone);
    expect(await runHttpCheck(shown.env, { ...CONFIG, baseUrl: 'http://inner.example.com' }, OPTIONS)).toMatchObject({ kind: 'refused' });
  });
});

describe('redirects', () => {
  it('are an ordinary answer when the check does not follow them', async () => {
    const result = response(await checkLocal((_req, res) => void res.writeHead(301, { location: 'http://127.0.0.1:1/' }).end()));
    expect(result).toMatchObject({ ok: false, status: 301, error: { text: 'HTTP 301' } });
  });

  it('stop at the limit: exactly at it is fine, one more is an error', async () => {
    const chain = (length: number): Handler => (req, res) => {
      const step = Number((req.url ?? '/').slice(2)) || 0;
      if (step < length) res.writeHead(302, { location: `/r${step + 1}` }).end();
      else res.end('done');
    };
    const atLimit = response(await checkLocal(chain(3), {}, FOLLOW));
    expect(atLimit.hops.map((hop) => hop.status)).toEqual([302, 302, 302, 200]);
    expect(await checkLocal(chain(4), {}, FOLLOW)).toMatchObject({ kind: 'failed', ok: false, code: 'ERR_TOO_MANY_REDIRECTS' });
    expect(await checkLocal((_req, res) => void res.writeHead(302, { location: '/health' }).end(), {}, FOLLOW)).toMatchObject({ code: 'ERR_TOO_MANY_REDIRECTS' });
  });

  it('without an address they are an ordinary answer, with two they are an error', async () => {
    expect(await checkLocal((_req, res) => void res.writeHead(302).end(), {}, FOLLOW)).toMatchObject({ kind: 'response', status: 302 });
    const two = await checkLocal((_req, res) => void res.writeHead(302, ['location', '/a', 'location', '/b']).end(), {}, FOLLOW);
    expect(two).toMatchObject({ kind: 'failed', ok: false, code: 'ERR_BAD_REDIRECT' });
    expect(await checkLocal((_req, res) => void res.writeHead(304, { location: '/a' }).end(), {}, FOLLOW)).toMatchObject({ kind: 'response', status: 304 });
  });

  it.each([
    [301, 'POST', 'GET'], [302, 'POST', 'GET'], [303, 'POST', 'GET'], [303, 'PUT', 'GET'], [301, 'PUT', 'PUT'], [307, 'POST', 'POST'], [308, 'POST', 'POST'],
    [303, 'HEAD', 'HEAD'], [302, 'GET', 'GET'],
  ] as const)('%i: %s becomes %s', async (status, method, expected) => {
    const methods: (string | undefined)[] = [];
    await checkLocal(
      (req, res) => {
        methods.push(req.method);
        if (req.url === '/health') res.writeHead(status, { location: '/next' }).end();
        else res.end();
      },
      { method },
      FOLLOW,
    );
    expect(methods).toEqual([method, expected]);
  });

  it('keep the headers inside the origin and drop all of them outside, also on the way back', async () => {
    const seen: string[] = [];
    const handler = (name: string, next: (url: string) => string | null): Handler => (req, res) => {
      seen.push(`${name}${req.url} ${req.headers.authorization ?? '-'} ${String(req.headers['x-mine'] ?? '-')} ${req.headers.host}`);
      const location = next(req.url ?? '');
      if (location === null) res.end();
      else res.writeHead(302, { location }).end();
    };
    const www = await serve(handler('www', (url) => (url === '/health' ? '/same' : url === '/same' ? 'http://other.example.com/x' : null)));
    const other = await serve(handler('other', () => 'http://www.example.com/back'));
    const { env } = publicEnv(www, { 'A www.example.com': [WWW], 'A other.example.com': [OTHER] }, { [`${OTHER}:80`]: other });
    const headers = [{ name: 'Authorization', value: 'Bearer abcdef', secret: true }, { name: 'X-Mine', value: 'plain', secret: false }];
    expect(await runHttpCheck(env, { ...CONFIG, headers }, FOLLOW)).toMatchObject({ ok: true });
    expect(seen).toEqual([
      'www/health Bearer abcdef plain www.example.com',
      'www/same Bearer abcdef plain www.example.com',
      'other/x - - other.example.com',
      'www/back - - www.example.com',
    ]);
  });

  it('another port of the same host is another origin', async () => {
    const auth: (string | undefined)[] = [];
    const second = await serve((req, res) => {
      auth.push(req.headers.authorization);
      res.end();
    });
    const first = await serve((_req, res) => void res.writeHead(302, { location: 'http://www.example.com:8080/' }).end());
    const { env } = publicEnv(first, undefined, { [`${WWW}:8080`]: second });
    await runHttpCheck(env, { ...CONFIG, headers: [{ name: 'Authorization', value: 'abcdef', secret: true }] }, FOLLOW);
    expect(auth).toEqual([undefined]);
  });

  it('the timeout covers all hops together', async () => {
    const result = await checkLocal(
      (_req, res) => void setTimeout(() => res.writeHead(302, { location: '/again' }).end(), 250),
      {},
      { ...FOLLOW, timeoutMs: 600 },
    );
    expect(result).toMatchObject({ kind: 'failed', cause: 'timeout', error: { text: 'timeout 600 ms' } });
    // no single hop was too slow
    expect(result.kind === 'failed' ? result.hops.length : 0).toBeGreaterThanOrEqual(1);
  });
});

describe('hostile servers', () => {
  it.each([[15_000, true], [17_000, false]])('response headers of %i bytes: accepted %s', async (size, accepted) => {
    const port = await listenRaw((socket) => void socket.once('data', () => socket.end(`HTTP/1.1 200 OK\r\nx-a: ${'b'.repeat(size)}\r\nContent-Length: 0\r\n\r\n`)));
    const result = await runHttpCheck(localEnv(), { ...CONFIG, baseUrl: `http://127.0.0.1:${port}` }, OPTIONS);
    expect(result).toMatchObject(accepted ? { kind: 'response', ok: true } : { kind: 'failed', code: 'HPE_HEADER_OVERFLOW' });
  });

  it('the connection ends at the limit, before anybody decodes or closes', async () => {
    const port = await listenRaw((socket) => void socket.once('data', () => socket.write(`HTTP/1.1 200 OK\r\n\r\n${'x'.repeat(200)}`)));
    const socket = await nodeDialer.dial({ address: '127.0.0.1', family: 4, port, signal: new AbortController().signal });
    const answer = await exchange(socket, { method: 'GET', path: '/', headers: [['Host', 'a']], maxBytes: 100 }, () => undefined);
    expect(await answer.body).toMatchObject({ truncated: true, bytes: Buffer.from('x'.repeat(100)) });
    expect(socket.destroyed).toBe(true);
  });

  it('a slow drip ends at the timeout', async () => {
    let sent = 0;
    const result = await checkLocal(
      (_req, res) => {
        res.writeHead(200);
        const timer = setInterval(() => {
          sent += 1;
          res.write('x');
        }, 20);
        res.on('close', () => clearInterval(timer));
      },
      {},
      { timeoutMs: 250 },
    );
    expect(result).toMatchObject({ kind: 'failed', ok: false, cause: 'timeout', error: { text: 'timeout 250 ms' } });
    expect(sent).toBeGreaterThan(0);
    await waitFor(() => openConnections() === 0, 'the connection is closed');
  });

  // The servers of these cases answer the request: one that speaks first is a case of its own (Node 26 refuses its socket).
  it('slow headers end at the timeout', async () => {
    const port = await listenRaw((socket) =>
      socket.once('data', () => {
        socket.write('HTTP/1.1 200 OK\r\n');
        const timer = setInterval(() => socket.write('x-a: b\r\n'), 20);
        socket.on('close', () => clearInterval(timer));
      }),
    );
    const result = await runHttpCheck(localEnv(), { ...CONFIG, baseUrl: `http://127.0.0.1:${port}` }, { ...OPTIONS, timeoutMs: 250 });
    expect(result).toMatchObject({ kind: 'failed', cause: 'timeout' });
  });

  it('endless informational answers end at the timeout', async () => {
    const port = await listenRaw((socket) =>
      socket.once('data', () => {
        const timer = setInterval(() => socket.write('HTTP/1.1 103 Early Hints\r\n\r\n'), 10);
        socket.on('close', () => clearInterval(timer));
      }),
    );
    const result = await runHttpCheck(localEnv(), { ...CONFIG, baseUrl: `http://127.0.0.1:${port}` }, { ...OPTIONS, timeoutMs: 250 });
    expect(result).toMatchObject({ kind: 'failed', cause: 'timeout' });
  });

  // Headers without end, as fast as the client reads them; `sent` counts what the server could write.
  const endlessHeaders = (sent: { bytes: number; closed: boolean }) => (socket: Socket) => {
    const send = (): void => {
      const line = `x-${'a'.repeat(1000)}: b\r\n`;
      while (!socket.destroyed && socket.write(line)) sent.bytes += line.length;
    };
    socket.on('error', () => undefined);
    socket.on('close', () => (sent.closed = true));
    socket.write('HTTP/1.1 200 OK\r\n');
    socket.on('drain', send);
    send();
  };

  it('endless headers are cut off at the limit and the connection is closed', async () => {
    const sent = { bytes: 0, closed: false };
    const port = await listenRaw((socket) => void socket.once('data', () => endlessHeaders(sent)(socket)));
    const result = await runHttpCheck(localEnv(), { ...CONFIG, baseUrl: `http://127.0.0.1:${port}` }, OPTIONS);
    expect(result).toMatchObject({ kind: 'failed', cause: 'network_error', code: 'HPE_HEADER_OVERFLOW', error: { text: 'HPE_HEADER_OVERFLOW' } });
    // cut off long before the timeout, not read on until it
    expect(result.kind === 'failed' ? result.latencyMs : Infinity).toBeLessThan(OPTIONS.timeoutMs / 2);
    await waitFor(() => sent.closed && openConnections() === 0, 'the connection is closed');
    // what the server got rid of is the limit plus what the buffers of both sides hold, not an endless stream
    expect(sent.bytes).toBeLessThan(16 * 1024 * 1024);
  });

  // A server that floods headers before it has the request. If they wait unread when node:http would send the request,
  // Node 26 refuses the socket (ECONNRESET, the request is never sent); if they were read already, or on Node 22, the
  // parser cuts them off. Which one happens is a race of the loopback; either way the check fails at once and closes.
  it.each([1, 2, 3, 4, 5])('endless headers of a server that speaks first fail at once, whatever Node does with them (%i)', async () => {
    const sent = { bytes: 0, closed: false };
    const port = await listenRaw(endlessHeaders(sent));
    const result = await runHttpCheck(localEnv(), { ...CONFIG, baseUrl: `http://127.0.0.1:${port}` }, OPTIONS);
    expect(result).toMatchObject({ kind: 'failed', ok: false, cause: 'network_error', judgesTarget: true });
    const code = result.kind === 'failed' ? result.code : null;
    expect(['HPE_HEADER_OVERFLOW', 'ECONNRESET']).toContain(code);
    expect(result).toMatchObject({ error: { text: code } });
    expect(result.kind === 'failed' ? result.latencyMs : Infinity).toBeLessThan(OPTIONS.timeoutMs / 2);
    await waitFor(() => sent.closed && openConnections() === 0, 'the connection is closed');
  });

  it('an endless body is cut at the limit and the connection is closed', async () => {
    let stopped = false;
    const result = response(
      await checkLocal((_req, res) => {
        const send = (): void => {
          if (!res.destroyed) res.write('x'.repeat(16_384), () => setImmediate(send));
        };
        res.on('close', () => (stopped = true));
        send();
      }),
    );
    expect(result).toMatchObject({ ok: true, body: { state: 'truncated', wireBytes: 65_536 } });
    expect(result.body.preview).toBe('x'.repeat(1000));
    await waitFor(() => stopped && openConnections() === 0, 'the server sees the end');
  });

  it('a body of exactly the limit is complete, one byte more is not', async () => {
    const body = { maxBytes: 100, maxDecodedBytes: 100, onExceeded: 'fail' } as const;
    const send = (length: number): Handler => (_req, res) => void res.end('x'.repeat(length));
    expect(await checkLocal(send(100), {}, { body })).toMatchObject({ kind: 'response', ok: true, body: { state: 'complete', wireBytes: 100 } });
    expect(await checkLocal(send(101), {}, { body })).toMatchObject({
      kind: 'response', ok: false, error: { key: 'checks.http.body_too_large' }, body: { state: 'truncated', wireBytes: 100 },
    });
    expect(await checkLocal(send(101), {}, { body: { ...body, onExceeded: 'truncate' } })).toMatchObject({ kind: 'response', ok: true, error: null });
    expect(await checkLocal((_req, res) => void res.writeHead(500).end('x'.repeat(101)), {}, { body })).toMatchObject({ error: { text: 'HTTP 500' } });
  });

  it('a cut body never satisfies a JSON condition', async () => {
    // valid JSON up to the limit, garbage behind it
    const result = await checkLocal((_req, res) => void res.end('{"a":1}garbage'), { expect: { status: 200, json_path: '$.a', equals: 1 } }, {
      body: { maxBytes: 7, maxDecodedBytes: 100, onExceeded: 'truncate' },
    });
    expect(result).toMatchObject({ kind: 'response', ok: false, error: { key: 'checks.http.body_not_json' } });
  });

  it.each([
    ['gzip', gzipSync(Buffer.alloc(50 * 1024 * 1024))], ['br', brotliCompressSync(Buffer.alloc(20 * 1024 * 1024))], ['deflate', deflateSync(Buffer.alloc(50 * 1024 * 1024))],
  ])('a %s bomb stops at the decoded limit', async (encoding, bomb) => {
    const before = process.memoryUsage().arrayBuffers;
    const result = response(
      await checkLocal((_req, res) => void res.writeHead(200, { 'content-encoding': encoding }).end(bomb), {}, {
        body: { maxBytes: 10 * 1024 * 1024, maxDecodedBytes: 10_000, onExceeded: 'fail' },
      }),
    );
    expect(result).toMatchObject({ ok: false, error: { key: 'checks.http.body_too_large' }, body: { state: 'truncated' } });
    expect(process.memoryUsage().arrayBuffers - before).toBeLessThan(30 * 1024 * 1024);
  });

  it.each([
    ['gzip', gzipSync('{"a":1}')], ['x-gzip', gzipSync('{"a":1}')], ['br', brotliCompressSync('{"a":1}')], ['deflate', deflateSync('{"a":1}')], [' GZIP ', gzipSync('{"a":1}')],
  ])('%s is decoded', async (encoding, body) => {
    const result = response(
      await checkLocal((_req, res) => void res.writeHead(200, { 'content-encoding': encoding }).end(body), { expect: { status: 200, json_path: '$.a', equals: 1 } }),
    );
    expect(result).toMatchObject({ ok: true, body: { wireBytes: body.length, preview: '{"a":1}' } });
  });

  it.each(['zstd', 'gzip, gzip', 'gzip, identity'])('the unknown encoding %s fails a JSON condition and shows nothing', async (encoding) => {
    const result = response(
      await checkLocal((_req, res) => void res.writeHead(200, { 'content-encoding': encoding }).end(gzipSync('{"a":1}')), { expect: { status: 200, json_path: '$.a', equals: 1 } }),
    );
    expect(result).toMatchObject({ ok: false, body: { state: 'undecodable', preview: '' } });
  });

  it.each([
    ['cut', gzipSync('x'.repeat(5000)).subarray(0, 20)], ['damaged', Buffer.concat([gzipSync('x').subarray(0, 12), Buffer.alloc(20, 0xff)])], ['plain', Buffer.from('not gzip')],
  ])('a %s gzip body is a failure', async (_name, body) => {
    const result = await checkLocal((_req, res) => void res.writeHead(200, { 'content-encoding': 'gzip' }).end(body));
    expect(result).toMatchObject({ kind: 'failed', ok: false, code: 'ERR_CONTENT_DECODING' });
  });

  it.each<readonly [string, string]>([
    ['garbage', 'SSH-2.0-OpenSSH_9.6\r\n'],
    ['a bad status', 'HTTP/1.1 abc OK\r\n\r\n'],
    ['a body shorter than promised', 'HTTP/1.1 200 OK\r\nContent-Length: 100\r\n\r\nshort'],
    ['broken chunks', 'HTTP/1.1 200 OK\r\nTransfer-Encoding: chunked\r\n\r\nzz\r\n'],
    ['nothing', ''],
  ])('%s is a failure, not a crash', async (_name, answer) => {
    const port = await listenRaw((socket) => void socket.once('data', () => socket.end(answer)));
    const result = await runHttpCheck(localEnv(), { ...CONFIG, baseUrl: `http://127.0.0.1:${port}` }, OPTIONS);
    expect(result).toMatchObject({ kind: 'failed', ok: false, cause: 'network_error' });
  });

  it('a reset in the middle of the body is a failure', async () => {
    const port = await listenRaw((socket) => {
      socket.once('data', () => {
        socket.write('HTTP/1.1 200 OK\r\nContent-Length: 1000\r\n\r\nabc');
        setTimeout(() => socket.resetAndDestroy(), 30);
      });
    });
    const result = await runHttpCheck(localEnv(), { ...CONFIG, baseUrl: `http://127.0.0.1:${port}` }, OPTIONS);
    expect(result).toMatchObject({ kind: 'failed', ok: false, cause: 'network_error' });
  });

  it('data behind the answer does no harm', async () => {
    const port = await listenRaw((socket) => void socket.once('data', () => socket.write('HTTP/1.1 200 OK\r\nContent-Length: 2\r\n\r\nokHTTP/1.1 500 X\r\n\r\n')));
    const result = await runHttpCheck(localEnv(), { ...CONFIG, baseUrl: `http://127.0.0.1:${port}` }, OPTIONS);
    expect(result).toMatchObject({ kind: 'response', status: 200, body: { preview: 'ok', state: 'complete' } });
  });

  it('a switch of protocols is a failure', async () => {
    const port = await listenRaw((socket) => void socket.once('data', () => socket.write('HTTP/1.1 101 Switching Protocols\r\nUpgrade: x\r\nConnection: upgrade\r\n\r\n')));
    const result = await runHttpCheck(localEnv(), { ...CONFIG, baseUrl: `http://127.0.0.1:${port}` }, OPTIONS);
    expect(result).toMatchObject({ kind: 'failed', ok: false, code: 'ERR_UNEXPECTED_UPGRADE' });
    await waitFor(() => openConnections() === 0, 'the connection is closed');
  });

  it('a reset in a close-delimited body is not the end of the body', async () => {
    const port = await listenRaw((socket) => {
      socket.once('data', () => {
        socket.write('HTTP/1.1 200 OK\r\n\r\npart one');
        setTimeout(() => socket.resetAndDestroy(), 30);
      });
    });
    const result = await runHttpCheck(localEnv(), { ...CONFIG, baseUrl: `http://127.0.0.1:${port}` }, OPTIONS);
    expect(result).toMatchObject({ kind: 'failed', ok: false, code: 'ECONNRESET' });
  });

  it('the end of the connection is the end of a close-delimited body', async () => {
    const port = await listenRaw((socket) => void socket.once('data', () => socket.end('HTTP/1.1 200 OK\r\n\r\npart one')));
    const result = await runHttpCheck(localEnv(), { ...CONFIG, baseUrl: `http://127.0.0.1:${port}` }, OPTIONS);
    expect(result).toMatchObject({ kind: 'response', ok: true, body: { state: 'complete', preview: 'part one' } });
  });

  it('a server that stops reading and writing after the limit is not waited for', async () => {
    // the rest of the promised body never comes: only the limit can end the check before the timeout of the clock, which stands still
    const clock = new ManualClock();
    const port = await serve((_req, res) => void res.writeHead(200, { 'content-length': '1000000' }).write('x'.repeat(200)));
    const result = await runHttpCheck({ ...localEnv(), clock }, { ...CONFIG, baseUrl: `http://127.0.0.1:${port}` }, { ...OPTIONS, body: { ...OPTIONS.body, maxBytes: 100 } });
    expect(result).toMatchObject({ kind: 'response', body: { state: 'truncated', wireBytes: 100 } });
    await waitFor(() => openConnections() === 0, 'the connection is closed');
    expect(clock.pendingTimers).toBe(0);
  });
});

describe('cancellation', () => {
  it('before the start: nothing is resolved or dialled', async () => {
    const { env, dns, dialer } = publicEnv(1);
    expect(await runHttpCheck(env, CONFIG, { ...OPTIONS, signal: AbortSignal.abort() })).toEqual({ kind: 'cancelled' });
    expect(dns.queries).toEqual([]);
    expect(dialer.dialled).toEqual([]);
  });

  it.each<readonly [string, Handler]>([
    ['while waiting for the answer', () => undefined],
    ['in the middle of the body', (_req, res) => void res.writeHead(200).write('abc')],
  ])('%s: the connection is closed and it is not a failure of the service', async (_name, handler) => {
    const port = await serve(handler);
    const controller = new AbortController();
    const running = runHttpCheck(localEnv(), { ...CONFIG, baseUrl: `http://127.0.0.1:${port}` }, { ...OPTIONS, signal: controller.signal });
    await waitFor(() => openConnections() === 1, 'connected');
    await new Promise((resolve) => setTimeout(resolve, 50));
    controller.abort();
    expect(await running).toEqual({ kind: 'cancelled' });
    await waitFor(() => openConnections() === 0, 'the connection is closed');
  });

  it('during the resolution and the connection', async () => {
    const never = () => new Promise<never>(() => undefined);
    const { env } = publicEnv(1);
    for (const part of [{ dns: { query: never } }, { dialer: { dial: never } }]) {
      const controller = new AbortController();
      const running = runHttpCheck({ ...env, ...part }, CONFIG, { ...OPTIONS, signal: controller.signal });
      setTimeout(() => controller.abort(), 20);
      expect(await running).toEqual({ kind: 'cancelled' });
      expect(await runHttpCheck({ ...env, ...part }, CONFIG, { ...OPTIONS, timeoutMs: 50 })).toMatchObject({ kind: 'failed', cause: 'timeout' });
    }
  });

  it('a socket that arrives too late is closed', async () => {
    const port = await serve((_req, res) => void res.end());
    const { env, dialer } = publicEnv(port);
    const slow = {
      dial: async (t: Parameters<typeof dialer.dial>[0]) => {
        await new Promise((resolve) => setTimeout(resolve, 100));
        return dialer.dial({ ...t, signal: new AbortController().signal });
      },
    };
    expect(await runHttpCheck({ ...env, dialer: slow }, CONFIG, { ...OPTIONS, timeoutMs: 30 })).toMatchObject({ kind: 'failed', cause: 'timeout' });
    await waitFor(() => dialer.sockets[0]?.destroyed === true, 'the late socket is destroyed');
  });

  it.each<readonly [string, Handler, Partial<HttpCheckOptions>]>([
    ['a success', (_req, res) => void res.end('x'), {}],
    ['a redirect chain', (req, res) => void (req.url === '/health' ? res.writeHead(302, { location: '/b' }) : res).end(), FOLLOW],
    ['a refused redirect', (_req, res) => void res.writeHead(302, { location: 'http://10.0.0.1/' }).end(), FOLLOW],
    ['a failure', (req) => void req.socket.destroy(), {}],
    ['a cut body', (_req, res) => void res.end('x'.repeat(100_000)), {}],
    ['a damaged body', (_req, res) => void res.writeHead(200, { 'content-encoding': 'gzip' }).end('x'), {}],
  ])('%s leaves no timers, no listeners and no connections behind', async (_name, handler, options) => {
    const clock = new ManualClock();
    const counted = countedSignal();
    const port = await serve(handler);
    const { env, dialer } = publicEnv(port, { 'A www.example.com': [WWW, OTHER] });
    const running = runHttpCheck({ ...env, clock }, CONFIG, { ...OPTIONS, ...options, signal: counted.signal });
    expect(counted.attached()).toBe(1);
    expect(clock.pendingTimers).toBe(1);
    await running;
    expect(counted.attached()).toBe(0);
    expect(clock.pendingTimers).toBe(0);
    expect(dialer.sockets.length).toBeGreaterThan(0);
    expect(dialer.sockets.every((socket) => socket.destroyed)).toBe(true);
    await waitFor(() => openConnections() === 0, 'the connections are closed');
  });
});

describe('time', () => {
  // every phase takes exactly as long as the fakes say
  async function timed(options: Partial<HttpCheckOptions>, expectation: HttpExpect = { status: 200 }) {
    const clock = new ManualClock();
    const port = await serve((_req, res) => {
      clock.advance(46);
      res.writeHead(200, { 'content-length': '2' });
      res.flushHeaders();
      setTimeout(() => {
        clock.advance(100);
        res.end('ok');
      }, 60);
    });
    const { env, dialer } = publicEnv(port);
    const dns = new FakeDns({ 'A www.example.com': [WWW] });
    return runHttpCheck(
      {
        ...env,
        clock,
        dns: {
          query: (q) => {
            if (q.type === 'A') clock.advance(4);
            return dns.query(q);
          },
        },
        dialer: {
          dial: async (target) => {
            const socket = await dialer.dial(target);
            clock.advance(11);
            return socket;
          },
        },
      },
      { ...CONFIG, expect: expectation },
      { ...OPTIONS, ...options },
    );
  }

  it('phases and the two meanings of the response time', async () => {
    expect(await timed({ latencyEnds: 'headers' })).toMatchObject({ latencyMs: 61, phases: { dns: 4, tcp: 11, tls: null, ttfb: 46 } });
    expect(await timed({ latencyEnds: 'body' })).toMatchObject({ latencyMs: 161, phases: { dns: 4, tcp: 11, tls: null, ttfb: 46 } });
  });

  it('max_ms exactly at the bound follows the rule of the check', async () => {
    const at = { status: 200, max_ms: 61 };
    expect(await timed({ latencyEnds: 'headers' }, at)).toMatchObject({ ok: true });
    expect(await timed({ latencyEnds: 'headers', rules: { ...OPTIONS.rules, maxMsBound: 'strict' } }, at)).toMatchObject({ ok: false, error: { key: 'checks.http.too_slow' } });
    expect(await timed({ latencyEnds: 'headers' }, { status: 200, max_ms: 60 })).toMatchObject({ ok: false });
    expect(await timed({ latencyEnds: 'body' }, at)).toMatchObject({ ok: false });
  });

  it('an answer just before the timeout counts, one exactly at it does not', async () => {
    expect(await timed({ timeoutMs: 162 })).toMatchObject({ kind: 'response', ok: true });
    expect(await timed({ timeoutMs: 161 })).toMatchObject({ kind: 'failed', cause: 'timeout', phases: { dns: 4, tcp: 11, ttfb: 46 } });
  });

  it('a timer that fires late does not turn a late answer into a success', async () => {
    const clock = new ManualClock();
    const port = await serve((_req, res) => {
      clock.now += 5000; // the clock moves, the timer does not
      res.end('ok');
    });
    const { env } = publicEnv(port);
    expect(await runHttpCheck({ ...env, clock }, CONFIG, { ...OPTIONS, timeoutMs: 5000 })).toMatchObject({ kind: 'failed', cause: 'timeout' });
  });

  it('unfinished phases are null', async () => {
    const { env } = publicEnv(1, { 'A www.example.com': [OTHER] });
    const result = await runHttpCheck({ ...env, clock: new ManualClock() }, CONFIG, OPTIONS);
    expect(result).toMatchObject({ kind: 'failed', phases: { dns: 0, tcp: null, tls: null, ttfb: null } });
  });
});

describe('secrets', () => {
  const SECRET = 'tok_0123456789abcdef';
  const headers = [{ name: 'X-Custom', value: `Bearer ${SECRET}`, secret: true }];

  const echo: Handler = (req, res) => {
    res.setHeader('x-echo', String(req.headers['x-custom']));
    res.end(JSON.stringify({ header: req.headers['x-custom'], list: [SECRET], long: `${'x'.repeat(190)}${SECRET}` }));
  };

  it.each<readonly [string, HttpExpect]>([
    ['preview', { status: 200 }],
    ['status error', { status: 500 }],
    ['compared value', { status: 200, json_path: '$.header', equals: 'other' }],
    ['compared value cut in the middle of the secret', { status: 200, json_path: '$.long', equals: 'other' }],
    ['expected value', { status: 200, json_path: '$.header', equals: `Bearer ${SECRET}` }],
    ['path', { status: 200, json_path: `$['${SECRET}']`, equals: 'x' }],
  ])('an echoed secret is not in the result: %s', async (_name, expectation) => {
    const result = response(await checkLocal(echo, { headers, expect: expectation }));
    const text = JSON.stringify(result);
    expect(text).not.toContain('tok_0');
    expect(text).toContain('[redacted]');
  });

  it('the comparison itself uses the real value', async () => {
    const result = await checkLocal(echo, { headers, expect: { status: 200, json_path: '$.header', equals: `Bearer ${SECRET}` } });
    expect(response(result).ok).toBe(true);
  });

  it('a compared value that looks like a credential is masked, also when it is not a secret of the check', async () => {
    const result = await checkLocal(json({ note: 'password=hunter22', mail: 'ivan.petrov@example.com' }), { expect: { status: 200, json_path: '$.note', equals: 'x' } });
    expect(JSON.stringify({ ...response(result), body: null })).not.toContain('hunter22');
    expect(response(result).error).toMatchObject({ key: 'checks.http.json_path_mismatch', params: { actual: '"password=[redacted]"' } });
  });

  it('the secret behind a prefix is hidden on its own', async () => {
    const result = await checkLocal((_req, res) => void res.end('abcdefgh'), { headers: [{ name: 'X-A', value: 'prefix:abcdefgh', secret: true, secretValue: 'abcdefgh' }] });
    expect(response(result).body.preview).toBe('[redacted]');
  });

  it('a number that is the secret is hidden too', async () => {
    const result = await checkLocal(json({ pin: 12345678 }), {
      headers: [{ name: 'X-Pin', value: '12345678', secret: true }],
      expect: { status: 200, json_path: '$.pin', equals: 1 },
    });
    expect(JSON.stringify(result)).not.toContain('12345678');
  });

  it('a redirect or an error does not carry it', async () => {
    const redirect = await checkLocal((_req, res) => void res.writeHead(302, { location: `http://127.0.0.1:1/?t=${SECRET}` }).end(), { headers }, FOLLOW);
    expect(redirect).toMatchObject({ kind: 'failed', code: 'ECONNREFUSED' });
    const refused = await checkLocal((_req, res) => void res.writeHead(302, { location: `http://10.0.0.1/?t=${SECRET}` }).end(), { headers }, FOLLOW);
    expect(refused).toMatchObject({ kind: 'refused' });
    expect(JSON.stringify([redirect, refused])).not.toContain('tok_0');
  });

  it('messages of errors do not reach the result', async () => {
    const { env } = publicEnv(1);
    expect(JSON.stringify(await runHttpCheck({ ...env, dialer: { dial: () => Promise.reject(Object.assign(new Error(SECRET), { code: 'EPIPE' })) } }, CONFIG, OPTIONS))).not.toContain('tok_0');
    const odd = Object.assign(new Error('x'), { code: `bad ${SECRET}` });
    const result = await runHttpCheck({ ...env, dialer: { dial: () => Promise.reject(odd) } }, CONFIG, OPTIONS);
    expect(result).toMatchObject({ kind: 'failed', code: null, error: { text: null } });
  });

  it('a mistake of the program is not a result of the service', async () => {
    const { env } = publicEnv(1);
    await expect(runHttpCheck({ ...env, dialer: { dial: () => Promise.reject(new TypeError('bug')) } }, CONFIG, OPTIONS)).rejects.toThrow('bug');
  });
});

describe('HTTPS', () => {
  const now = Date.now();
  const pki = makePki(now);
  const foreign = makePki(now, 'Foreign Root');
  const trust = { kind: 'custom', ca: [pki.root.cert] } as const;

  async function checkTls(leaf: { readonly cert: string; readonly key: string }, config: Partial<HttpCheckConfig> = {}, extra: Partial<ProbeEnv> = {}) {
    const names: (string | false | null)[] = [];
    const server = createTlsServer({ cert: leaf.cert, key: leaf.key }, (_req, res) => void res.end('secure'));
    server.on('secureConnection', (socket: TLSSocket) => names.push(socket.servername));
    const port = await listen(server);
    const dialer = new MapDialer({ [`${WWW}:443`]: port });
    const env = makeEnv({ dialer, dns: new FakeDns({ 'A www.example.com': [WWW] }), trust, ...extra });
    const result = await runHttpCheck(env, { ...CONFIG, baseUrl: 'https://www.example.com', ...config }, OPTIONS);
    return { result, names };
  }

  it('verifies the certificate by the original name, sends it as SNI and reports the version', async () => {
    const { result, names } = await checkTls(pki.issue({}));
    expect(result).toMatchObject({ kind: 'response', ok: true, tlsVersion: 'TLSv1.3', body: { preview: 'secure' } });
    expect(result.kind === 'response' && result.phases.tls !== null).toBe(true);
    expect(names).toEqual(['www.example.com']);
  });

  it('SNI has no trailing dot (possible in a redirect only)', async () => {
    const names: (string | false | null)[] = [];
    const leaf = pki.issue({});
    const server = createTlsServer({ cert: leaf.cert, key: leaf.key }, (req, res) => void (req.url === '/health' ? res.writeHead(302, { location: 'https://www.example.com./b' }) : res).end('end'));
    server.on('secureConnection', (socket: TLSSocket) => names.push(socket.servername));
    const env = makeEnv({ dialer: new MapDialer({ [`${WWW}:443`]: await listen(server) }), dns: new FakeDns({ 'A www.example.com': [WWW] }), trust });
    expect(await runHttpCheck(env, { ...CONFIG, baseUrl: 'https://www.example.com' }, FOLLOW)).toMatchObject({ ok: true, body: { preview: 'end' } });
    expect(names).toEqual(['www.example.com', 'www.example.com']);
  });

  it('minTlsVersion is the rule of the check', async () => {
    const leaf = pki.issue({});
    const server = createTlsServer({ cert: leaf.cert, key: leaf.key, maxVersion: 'TLSv1.2' }, (_req, res) => void res.end());
    server.on('tlsClientError', () => undefined);
    const env = makeEnv({ dialer: new MapDialer({ [`${WWW}:443`]: await listen(server) }), dns: new FakeDns({ 'A www.example.com': [WWW] }), trust });
    const config = { ...CONFIG, baseUrl: 'https://www.example.com' };
    expect(await runHttpCheck(env, config, OPTIONS)).toMatchObject({ ok: true, tlsVersion: 'TLSv1.2' });
    expect(await runHttpCheck(env, config, { ...OPTIONS, minTlsVersion: 'TLSv1.3' })).toMatchObject({ kind: 'failed', ok: false, cause: 'network_error' });
  });

  it('an address needs a certificate for the address and sends no SNI', async () => {
    const good = await checkTls(pki.issue({ dns: [], ips: [[93, 184, 215, 14]] }), { baseUrl: `https://${WWW}` });
    expect(good.result).toMatchObject({ ok: true });
    expect(good.names[0] === false || good.names[0] === '' || good.names[0] === null).toBe(true);
    expect((await checkTls(pki.issue({}), { baseUrl: `https://${WWW}` })).result).toMatchObject({ code: 'ERR_TLS_CERT_ALTNAME_INVALID' });
  });

  it.each([
    ['expired', () => pki.issue({ notBefore: now - 86_400_000 * 10, notAfter: now - 86_400_000 }), 'CERT_HAS_EXPIRED'],
    ['not yet valid', () => pki.issue({ notBefore: now + 86_400_000, notAfter: now + 86_400_000 * 10 }), 'CERT_NOT_YET_VALID'],
    ['for another name', () => pki.issue({ dns: ['other.example.com'] }), 'ERR_TLS_CERT_ALTNAME_INVALID'],
    ['of an unknown authority', () => foreign.issue({}), 'UNABLE_TO_VERIFY_LEAF_SIGNATURE'],
  ])('a certificate that is %s fails the check', async (_name, leaf, code) => {
    expect((await checkTls(leaf())).result).toMatchObject({ kind: 'failed', ok: false, code, error: { text: code } });
  });

  it('NODE_TLS_REJECT_UNAUTHORIZED does not switch the verification off', async () => {
    const before = process.env.NODE_TLS_REJECT_UNAUTHORIZED;
    process.env.NODE_TLS_REJECT_UNAUTHORIZED = '0';
    try {
      expect((await checkTls(foreign.issue({}))).result).toMatchObject({ kind: 'failed', ok: false });
    } finally {
      if (before === undefined) delete process.env.NODE_TLS_REJECT_UNAUTHORIZED;
      else process.env.NODE_TLS_REJECT_UNAUTHORIZED = before;
    }
  });

  it.each<readonly [string, string | Buffer]>([
    ['plain HTTP', 'HTTP/1.1 400 Bad Request\r\n\r\n'], ['garbage', Buffer.alloc(200, 0x41)], ['a cut record', Buffer.from([0x16, 3, 3, 0, 100, 2])], ['nothing', ''],
  ])('malformed TLS: %s', async (_name, answer) => {
    const port = await listenRaw((socket) => void socket.once('data', () => socket.end(answer)));
    const env = makeEnv({ dialer: new MapDialer({ [`${WWW}:443`]: port }), dns: new FakeDns({ 'A www.example.com': [WWW] }), trust });
    const result = await runHttpCheck(env, { ...CONFIG, baseUrl: 'https://www.example.com' }, OPTIONS);
    expect(result).toMatchObject({ kind: 'failed', ok: false, cause: 'network_error', phases: { tls: null } });
  });

  it('a silent handshake ends at the timeout and closes the connection', async () => {
    const port = await listenRaw((socket) => void socket.resume());
    const env = makeEnv({ dialer: new MapDialer({ [`${WWW}:443`]: port }), dns: new FakeDns({ 'A www.example.com': [WWW] }), trust });
    const result = await runHttpCheck(env, { ...CONFIG, baseUrl: 'https://www.example.com' }, { ...OPTIONS, timeoutMs: 150 });
    expect(result).toMatchObject({ kind: 'failed', cause: 'timeout', phases: { tls: null } });
    await waitFor(() => openConnections() === 0, 'the connection is closed');
  });

  it('closes its connections: an answer that never ends, a refused certificate', async () => {
    const leaf = pki.issue({});
    const server = createTlsServer({ cert: leaf.cert, key: leaf.key }, (_req, res) => void res.writeHead(200).write('abc'));
    server.on('tlsClientError', () => undefined);
    const env = makeEnv({ dialer: new MapDialer({ [`${WWW}:443`]: await listen(server) }), dns: new FakeDns({ 'A www.example.com': [WWW] }), trust });
    const config = { ...CONFIG, baseUrl: 'https://www.example.com' };
    expect(await runHttpCheck(env, config, { ...OPTIONS, timeoutMs: 200 })).toMatchObject({ kind: 'failed', cause: 'timeout' });
    await waitFor(() => openConnections() === 0, 'closed after the timeout');
    const strict = { ...env, trust: { kind: 'custom', ca: [foreign.root.cert] } } as const;
    expect(await runHttpCheck(strict, config, OPTIONS)).toMatchObject({ kind: 'failed', cause: 'network_error' });
    await waitFor(() => openConnections() === 0, 'closed after the refusal');
  });

  it('does not speak TLS 1.1', async () => {
    const leaf = pki.issue({});
    const server = createRawTls({ cert: leaf.cert, key: leaf.key, maxVersion: 'TLSv1.1', minVersion: 'TLSv1', ciphers: 'DEFAULT@SECLEVEL=0' });
    server.on('tlsClientError', () => undefined);
    const port = await listen(server);
    const env = makeEnv({ dialer: new MapDialer({ [`${WWW}:443`]: port }), dns: new FakeDns({ 'A www.example.com': [WWW] }), trust });
    expect(await runHttpCheck(env, { ...CONFIG, baseUrl: 'https://www.example.com' }, OPTIONS)).toMatchObject({ kind: 'failed', cause: 'network_error' });
  });

  it('a redirect from https to http needs permission; http to https is followed without the headers', async () => {
    const plain = await serve((_req, res) => void res.end('plain'));
    const leaf = pki.issue({});
    const secure = await listen(createTlsServer({ cert: leaf.cert, key: leaf.key }, (_req, res) => void res.writeHead(302, { location: 'http://www.example.com/' }).end()));
    const env = makeEnv({ dialer: new MapDialer({ [`${WWW}:443`]: secure, [`${WWW}:80`]: plain }), dns: new FakeDns({ 'A www.example.com': [WWW] }), trust });
    const config = { ...CONFIG, baseUrl: 'https://www.example.com' };
    expect(await runHttpCheck(env, config, FOLLOW)).toMatchObject({ kind: 'refused', reason: 'redirect_downgrade', hop: 1 });
    expect(await runHttpCheck(env, config, { ...OPTIONS, redirects: { mode: 'follow', max: 1, allowDowngrade: true } })).toMatchObject({
      kind: 'response', ok: true, tlsVersion: null, body: { preview: 'plain' },
    });
  });
});

describe('IPv6', () => {
  it('a literal address is dialled as it is and kept in Host', async () => {
    const hosts: (string | undefined)[] = [];
    const port = await serve((req, res) => {
      hosts.push(req.headers.host);
      res.end();
    });
    const dialer = new MapDialer({ '2606:4700:4700::1111:8080': port });
    const result = await runHttpCheck(makeEnv({ dialer }), { ...CONFIG, baseUrl: 'http://[2606:4700:4700:0::1111]:8080' }, OPTIONS);
    expect(result).toMatchObject({ ok: true, phases: { dns: null } });
    expect(hosts).toEqual(['[2606:4700:4700::1111]:8080']);
  });
});

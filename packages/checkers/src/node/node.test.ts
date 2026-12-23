import { request as httpRequest } from 'node:http';
import type net from 'node:net';
import { JsonPayload } from '@dozor/contracts/common';
import { CONFIGS } from '@dozor/contracts/checks';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { NodeOptions, NodeRules } from './node.ts';
import { MAX_BODY_BYTES, nodeConfigProblem, runNode } from './node.ts';
import type { OutcomeRules } from './shared/result.ts';
import { OUTCOMES, QUIET_OUTCOMES, STRICT } from './shared/testing/rules.ts';
import { clientSockets, http, listen, loopback, onRequest, timers } from './shared/testing/server.ts';
import type { TestServer } from './shared/testing/server.ts';
import { testCertificate } from './shared/testing/x509.ts';
import { NODE_SAMPLE, scrape } from './testing/scrape.ts';

const servers: TestServer[] = [];
afterEach(async () => {
  for (const server of servers.splice(0)) await server.close();
});
async function serve(answer: (head: string, socket: net.Socket) => void, certificate?: ReturnType<typeof testCertificate>): Promise<number> {
  const server = await listen((socket) => onRequest(socket, (head) => answer(head, socket)), certificate);
  servers.push(server);
  return server.port;
}

const rules: NodeRules = {
  ignoredFsTypes: ['tmpfs'],
  cpuIdleModes: ['idle'],
  maxSampleAgeMs: 600_000,
  cpuStepBackS: 0,
  withoutPreviousSample: 'no_data',
  outcomes: OUTCOMES,
};
const withOutcomes = (change: Partial<OutcomeRules>): Partial<NodeOptions> => ({ rules: { ...rules, outcomes: { ...OUTCOMES, ...change } } });
const options = (extra: Partial<NodeOptions> = {}): NodeOptions => ({
  timeoutMs: 3000,
  approve: loopback().approve,
  ca: null,
  nowMs: 1_700_000_000_000,
  previous: null,
  rules,
  ...extra,
});
const config = (port: number, path = '/metrics', scheme = 'http') => ({ ...NODE_SAMPLE, url: `${scheme}://node.test:${port}${path}` });
const run = (port: number, extra: Partial<NodeOptions> = {}) => runNode(config(port), options(extra));

describe('config', () => {
  it('the sample of the contract is a valid config in both directions', () => {
    expect(CONFIGS.node('req').safeParse(NODE_SAMPLE).success).toBe(true);
    expect(nodeConfigProblem(NODE_SAMPLE)).toBeNull();
    expect(nodeConfigProblem({ ...NODE_SAMPLE, cpu: [90, null] })).toBeNull();
  });

  it.each([
    ['url', { url: undefined }],
    ['disk', { disk: undefined }],
    ['mem', { mem: undefined }],
    ['cpu', { cpu: undefined }],
    ['url', { url: 'ftp://h/' }],
    ['url', { url: 'http://user:pw@h/' }],
    ['url', { url: 'http://h:0/' }],
    ['disk.0', { disk: ['80', 95] }],
    ['mem', { mem: [95, 85] }],
    ['cpu.1', { cpu: [90, 101] }],
    // "More or equal 0 %" would always alert.
    ['disk', { disk: [0, 95] }],
    ['mem', { mem: [0, 0] }],
    ['cpu', { cpu: [0, null] }],
  ])('%s missing or wrong: nothing is invented, the field is named, nothing is sent', async (field, change) => {
    const bad = { ...NODE_SAMPLE, ...change };
    expect(nodeConfigProblem(bad)).toMatchObject({ code: 'config_invalid', params: { field } });
    const hook = loopback();
    expect(await runNode(bad, options({ approve: hook.approve }))).toMatchObject({ outcome: 'no_data', error: { code: 'config_invalid', params: { field } } });
    expect(hook.asked).toEqual([]);
  });

  it.each([null, undefined, 'x', [], 1])('%s is not a config', async (value) => {
    expect(await runNode(value, options())).toMatchObject({ outcome: 'no_data', error: { code: 'config_invalid' } });
  });

  const broken: readonly (readonly [string, object])[] = [
    ['rules', { rules: undefined }],
    ['outcomes', { rules: { ...rules, outcomes: undefined } }],
    // A denial is not a rule (T-422): it may be absent, and only 'fail' is accepted.
    ...Object.keys(QUIET_OUTCOMES).map((name) => [name, { rules: { ...rules, outcomes: { ...OUTCOMES, [name]: undefined } } }] as const),
    ['denied', { rules: { ...rules, outcomes: { ...OUTCOMES, denied: 'no_data' } } }],
    ['denied', { rules: { ...rules, outcomes: { ...OUTCOMES, denied: null } } }],
    ['cpuStepBackS', { rules: { ...rules, cpuStepBackS: undefined } }],
    ['cpuStepBackS', { rules: { ...rules, cpuStepBackS: NaN } }],
    ['cpuStepBackS', { rules: { ...rules, cpuStepBackS: -1 } }],
    ['cpuStepBackS', { rules: { ...rules, cpuStepBackS: 10.01 } }],
    ['withoutPreviousSample', { rules: { ...rules, withoutPreviousSample: undefined } }],
    ['ignoredFsTypes', { rules: { ...rules, ignoredFsTypes: undefined } }],
    ['ignoredFsTypes', { rules: { ...rules, ignoredFsTypes: [1] } }],
    ['cpuIdleModes', { rules: { ...rules, cpuIdleModes: [] } }],
    ['maxSampleAgeMs', { rules: { ...rules, maxSampleAgeMs: undefined } }],
    ['maxSampleAgeMs', { rules: { ...rules, maxSampleAgeMs: NaN } }],
    ['nowMs', { nowMs: NaN }],
    ['timeoutMs', { timeoutMs: 1500.5 }],
    ['timeoutMs', { timeoutMs: 0 }],
    ['timeoutMs', { timeoutMs: NaN }],
    ['timeoutMs', { timeoutMs: 600_001 }],
    ['approve', { approve: undefined }],
    ['ca', { ca: 'not a certificate' }],
    ['ca', { ca: undefined }],
  ];
  it.each(broken)('option %s has no default', async (field, change) => {
    // Options of a caller that does not check types.
    const unchecked: NodeOptions = { ...options(), ...change };
    expect(await runNode(NODE_SAMPLE, unchecked)).toMatchObject({ outcome: 'no_data', error: { code: 'options_invalid', params: { field } } });
  });
});

describe('a scrape', () => {
  it('healthy in the second run: the state of the first one gives the CPU', async () => {
    let cpu: [string, string] = ['100', '900'];
    const port = await serve((_head, s) => s.end(http(200, scrape({ cpu: [cpu] }))));
    const first = await run(port);
    expect(first).toMatchObject({ outcome: 'no_data', level: 'no_data', error: null });
    expect(first.conditions.map((c) => [c.name, c.level, c.reason])).toEqual([
      ['disk', 'ok', null],
      ['memory', 'ok', null],
      ['cpu', 'no_data', 'no_previous_sample'],
    ]);
    cpu = ['110', '990'];
    const second = await run(port, { previous: JSON.parse(JSON.stringify(first.state)), nowMs: 1_700_000_030_000 });
    expect(second).toMatchObject({ outcome: 'ok', level: 'ok', payload: { cpu: { used_pct: 10 }, memory: { used_pct: 50 } } });
    expect(JsonPayload.safeParse(second.payload).success).toBe(true);
  });

  it('keeps no state between runs of its own', async () => {
    const port = await serve((_head, s) => s.end(http(200, scrape())));
    await run(port);
    expect((await run(port, { nowMs: 1_700_000_030_000 })).conditions[2]).toMatchObject({ name: 'cpu', reason: 'no_previous_sample' });
  });

  it('a full disk fails although the CPU is unknown', async () => {
    const port = await serve((_head, s) => s.end(http(200, scrape({ disks: [['/', '100', '4']] }))));
    expect(await run(port)).toMatchObject({ outcome: 'fail', level: 'critical', error: null });
  });

  it('metrics of another service on the port: node-exporter is gone, that is a failure', async () => {
    const port = await serve((_head, s) => s.end(http(200, 'up 1\ngo_goroutines 8\n')));
    expect(await run(port)).toMatchObject({ outcome: 'fail', state: null, error: { code: 'bad_response', params: { what: 'not_node_exporter' } } });
  });
  it('a page with only some of the metrics is no data in the others', async () => {
    const port = await serve((_head, s) => s.end(http(200, 'node_boot_time_seconds 1\n')));
    const result = await run(port);
    expect(result).toMatchObject({ outcome: 'no_data', state: null, error: null });
    expect(result.conditions.every((c) => c.level === 'no_data' && c.reason !== null)).toBe(true);
  });

  it('asks for exactly the configured address, without credentials and without compression', async () => {
    let head = '';
    const hook = loopback();
    const port = await serve((h, s) => {
      head = h;
      s.end(http(200, scrape()));
    });
    await runNode(config(port, '/a%20b/metrics?collect[]=cpu#part'), options({ approve: hook.approve }));
    expect(head.split('\r\n')).toEqual([
      'GET /a%20b/metrics?collect[]=cpu HTTP/1.1',
      'accept: text/plain;version=0.0.4',
      `host: node.test:${port}`,
      'accept-encoding: identity',
      'user-agent: dozor',
      'connection: close',
    ]);
    expect(hook.asked).toEqual([{ host: 'node.test', port }]);
  });

  it('a target of other cases does not change the result of a state', async () => {
    const port = await serve((_head, s) => s.end(http(200, scrape({ cpu: [['1', '1']] }))));
    const first = await run(port);
    expect((await run(port, { previous: { ...first.state, at_ms: 'x' }, nowMs: 1_700_000_030_000 })).conditions[2]).toMatchObject({ reason: 'no_previous_sample' });
  });

  it.each([
    ['a redirect', http(302, '', { Location: 'http://169.254.169.254/' }), 'redirect_refused', 'fail'],
    ['an error of the server', http(500, 'stack trace'), 'http_status', 'fail'],
    ['no content', http(204, ''), 'http_status', 'fail'],
    ['gzip', http(200, scrape(), { 'Content-Encoding': 'gzip' }), 'bad_response', 'fail'],
    ['identity and gzip', Buffer.from(`HTTP/1.1 200 OK\r\nContent-Encoding: identity\r\nContent-Encoding: br\r\nContent-Length: ${scrape().length}\r\n\r\n${scrape()}`), 'bad_response', 'fail'],
    ['a page of HTML', http(200, '<html></html>\n'), 'bad_response', 'fail'],
    ['an empty page', http(200, ''), 'bad_response', 'fail'],
    ['not HTTP', Buffer.from('220 smtp ready\r\n'), 'bad_response', 'fail'],
    // Only the right answer can be too large. Everything else is a failure of the target, whatever its size.
    ['a scrape over the limit', http(200, scrape() + '# filler\n'.repeat(Math.ceil(MAX_BODY_BYTES / 9))), 'too_large', 'no_data'],
    ['a scrape over the limit in one chunk', Buffer.concat([Buffer.from('HTTP/1.1 200 OK\r\nTransfer-Encoding: chunked\r\n\r\n900000\r\n'), Buffer.from(scrape()), Buffer.alloc(0x900000, '#\n')]), 'too_large', 'no_data'],
    ['a large page of HTML', http(200, '<p>\n'.repeat(MAX_BODY_BYTES / 2)), 'bad_response', 'fail'],
    ['a large page of another service', http(200, 'up 1\n'.repeat(MAX_BODY_BYTES / 4)), 'bad_response', 'fail'],
    ['a large error page of a proxy', http(502, Buffer.alloc(MAX_BODY_BYTES + 1, 'x')), 'http_status', 'fail'],
    ['an error page that announces a huge size', Buffer.from('HTTP/1.1 503 X\r\nContent-Length: 99999999999\r\n\r\n'), 'http_status', 'fail'],
    ['a compressed error page', http(504, 'x', { 'Content-Encoding': 'gzip' }), 'http_status', 'fail'],
    ['an error page without a size', Buffer.from('HTTP/1.0 500 X\r\n\r\ntext'), 'http_status', 'fail'],
    ['a header without end', Buffer.from(`HTTP/1.1 200 OK\r\nX: ${'a'.repeat(70_000)}\r\n\r\n`), 'bad_response', 'fail'],
  ])('%s', async (_name, answer, code, outcome) => {
    const hook = loopback();
    const port = await serve((_head, s) => s.end(answer));
    const result = await runNode(config(port), options({ approve: hook.approve }));
    expect(result).toMatchObject({ outcome, error: { code }, conditions: [], payload: null, state: null });
    // A redirect is not followed: one address was asked for, the configured one.
    expect(hook.asked).toEqual([{ host: 'node.test', port }]);
    expect(JSON.stringify(result)).not.toMatch(/stack trace|169\.254|node\.test|127\.0\.0\.1/);
  });

  it('a body exactly at the limit is read', async () => {
    const tail = scrape();
    const filler = Buffer.alloc(MAX_BODY_BYTES - tail.length, '#');
    filler.forEach((_b, i) => {
      if (i % 60_000 === 59_999 || i === filler.length - 1) filler[i] = 10;
    });
    const port = await serve((_head, s) => s.end(http(200, Buffer.concat([filler, Buffer.from(tail)]))));
    expect(await run(port)).toMatchObject({ error: null, payload: { memory: { used_pct: 50 } } });
  });

  it.each([
    [401, 'auth_failed'],
    [403, 'forbidden'],
  ])('%i is a failure whatever the rules are (Q-59, owner 2026-12-23, T-422)', async (status, code) => {
    const port = await serve((_head, s) => s.end(http(status, '')));
    for (const outcomes of [OUTCOMES, QUIET_OUTCOMES, STRICT]) {
      const result = await run(port, { rules: { ...rules, outcomes } });
      expect(result).toMatchObject({ outcome: 'fail', level: 'failed', error: { code, params: {} }, conditions: [] });
    }
  });
  it('a caller that asks for a denial to be no data is refused before anything is asked', async () => {
    let asked = 0;
    const port = await serve((_head, s) => {
      asked += 1;
      s.end(http(401, ''));
    });
    const outcomes = { ...QUIET_OUTCOMES, denied: 'no_data' } as unknown as OutcomeRules;
    expect(await run(port, { rules: { ...rules, outcomes } })).toMatchObject({ outcome: 'no_data', error: { code: 'options_invalid', params: { field: 'denied' } } });
    expect(asked).toBe(0);
  });
  it('a page over the limit and a refused address are what the caller says they are (Q-59)', async () => {
    const port = await serve((_head, s) => s.end(http(200, scrape() + '# filler\n'.repeat(Math.ceil(MAX_BODY_BYTES / 9)))));
    for (const outcome of ['fail', 'no_data'] as const) {
      expect(await run(port, withOutcomes({ overLimit: outcome }))).toMatchObject({ outcome, error: { code: 'too_large' } });
      const refused = { ...withOutcomes({ addressRefused: outcome }), approve: () => Promise.resolve(null) };
      expect(await run(port, refused)).toMatchObject({ outcome, error: { code: 'address_refused' } });
    }
  });
  it('a name that does not resolve is a failure of the target, whatever the rules say', async () => {
    const approve = (): Promise<string> => Promise.reject(new Error('ENOTFOUND'));
    for (const outcome of ['fail', 'no_data'] as const) {
      const extra = { ...withOutcomes({ addressRefused: outcome, overLimit: outcome, unsupported: outcome, partlyUnreachable: outcome }), approve };
      expect(await run(9100, extra)).toMatchObject({ outcome: 'fail', error: { code: 'address_unavailable' } });
    }
  });
  it('more CPU series than the state takes are what the caller says they are, and nothing is kept', async () => {
    const cpu = Array.from({ length: 4097 }, () => ['1', '1'] as const);
    const port = await serve((_head, s) => s.end(http(200, scrape({ cpu }))));
    const result = await run(port);
    expect(result.state).toBeNull();
    expect(result.conditions[2]).toMatchObject({ name: 'cpu', level: 'no_data', reason: 'too_large' });
    expect((await run(port, withOutcomes({ overLimit: 'fail' }))).conditions[2]).toMatchObject({ level: 'failed', reason: 'too_large' });
  });
  it('the first run without the CPU, when the caller says so (Q-59); a broken CPU is never left out', async () => {
    const skip: Partial<NodeOptions> = { rules: { ...rules, withoutPreviousSample: 'skip_cpu' } };
    let body = scrape();
    const port = await serve((_head, s) => s.end(http(200, body)));
    const first = await run(port, skip);
    expect(first).toMatchObject({ outcome: 'ok', conditions: [{ name: 'disk' }, { name: 'memory' }] });
    expect(first.state).not.toBeNull();
    body = scrape({ cpu: [] });
    expect(await run(port, skip)).toMatchObject({ outcome: 'no_data' });
  });
  it('a state holds no url and no text of the target', async () => {
    const port = await serve((_head, s) => s.end(http(200, 'node_cpu_seconds_total{cpu="leaked-cpu",mode="leaked-mode"} 1\n')));
    const result = await runNode(config(port, '/metrics?token=secret-in-url'), options());
    expect(result.state).toMatchObject({ version: 2, seconds: [1] });
    expect(JSON.stringify(result)).not.toMatch(/secret-in-url|leaked|node\.test|metrics/);
  });
  it.each([
    ['closed', ''],
    ['closed, HTTP/1.0', 'Connection: close\r\n'],
  ])('a body that ends with the connection is refused: half of a page would look complete (%s)', async (_name, header) => {
    // Cut at a line end, the full disk is behind the cut.
    const whole = scrape({ disks: [['/', '100', '90'], ['/data', '100', '1']] });
    const half = whole.slice(0, whole.indexOf('node_filesystem_size_bytes', whole.indexOf('"/"} 90')));
    const port = await serve((_head, s) => s.end(`HTTP/1.1 200 OK\r\n${header}\r\n${half}`));
    expect(await run(port)).toMatchObject({ outcome: 'fail', error: { code: 'bad_response', params: { what: 'framing' } } });
  });
  const chunks = `${Buffer.byteLength(scrape()).toString(16)}\r\n${scrape()}\r\n0\r\n\r\n`;
  it.each(['chunked', 'Chunked', ' \tchunked '])('%j is the encoding with an end of its own', async (value) => {
    const port = await serve((_head, s) => s.end(`HTTP/1.1 200 OK\r\nTransfer-Encoding:${value}\r\n\r\n${chunks}`));
    expect((await run(port)).error).toBeNull();
  });
  it('a framed body that arrives together with the end of the connection, or long before it, is read', async () => {
    const body = http(200, scrape());
    const port = await serve((head, s) => (head.includes('/late') ? s.write(body) : s.end(body)));
    expect((await run(port)).error).toBeNull();
    expect((await runNode(config(port, '/late'), options())).error).toBeNull();
  });
  const chunkedWith = (byte: number): Buffer =>
    Buffer.concat([Buffer.from('HTTP/1.1 200 OK\r\nTransfer-Encoding: chunked'), Buffer.from([byte]), Buffer.from('\r\n\r\n')]);
  it.each([0xa0, 0x85])('chunked with the byte %i is another encoding: the body ends with the connection', async (byte) => {
    const port = await serve((_head, s) => s.end(Buffer.concat([chunkedWith(byte), Buffer.from(scrape())])));
    expect(await run(port)).toMatchObject({ outcome: 'fail', error: { code: 'bad_response', params: { what: 'framing' } } });
  });
  // The parser of Node 22 takes `chunked` and a tab for another encoding (the body ends with the connection), that of Node 26
  // for `chunked`: the tab is white space around the value (RFC 9110). The tab cannot be seen in the headers, the parser decides.
  // Either way half of a page is never complete, and a plain body behind `chunked` is never read as one.
  it('chunked with a tab is what the parser of this Node makes of it, never half a page', async () => {
    const tabIsChunked = await parserTakesTabForChunked();
    const plain = await serve((_head, s) => s.end(Buffer.concat([chunkedWith(0x09), Buffer.from(scrape())])));
    const framed = await serve((_head, s) => s.end(Buffer.concat([chunkedWith(0x09), Buffer.from(chunks)])));
    if (tabIsChunked) {
      // the text of the page is no chunk size: a parse error, which has no `what`
      const refused = await run(plain);
      expect(refused).toMatchObject({ outcome: 'fail', error: { code: 'bad_response' } });
      expect(refused.error?.params).toEqual({});
      expect(await run(framed)).toMatchObject({ error: null, payload: { memory: { used_pct: 50 } } });
    } else {
      for (const port of [plain, framed]) {
        expect(await run(port)).toMatchObject({ outcome: 'fail', error: { code: 'bad_response', params: { what: 'framing' } } });
      }
    }
  });
});

/** Whether the node:http of this process reads `Transfer-Encoding: chunked<TAB>` as chunked; asked of node:http itself. */
async function parserTakesTabForChunked(): Promise<boolean> {
  const port = await serve((_head, s) => s.end('HTTP/1.1 200 OK\r\nTransfer-Encoding: chunked\t\r\n\r\n2\r\nok\r\n0\r\n\r\n'));
  return new Promise<boolean>((resolve, reject) => {
    const req = httpRequest({ host: '127.0.0.1', port, path: '/', agent: false }, (res) => {
      let text = '';
      res.setEncoding('latin1');
      res.on('data', (piece: string) => (text += piece));
      res.on('end', () => resolve(text === 'ok'));
      res.on('error', reject);
    });
    req.on('error', reject);
    req.end();
  });
}

describe('TLS', () => {
  const good = testCertificate({ dns: ['node.test'], ips: ['127.0.0.9'] });
  const body = http(200, scrape());
  /** The config names a CA exactly when the options have its value. */
  const secure = (port: number, ca: string | null, url = `https://node.test:${port}/metrics`) => ({ ...NODE_SAMPLE, url, ...(ca === null ? {} : { ca: { secret: 'node-ca' } }) });
  it.each([
    ['secret_missing', { ca: { secret: 'node-ca' } }, null],
    ['options_invalid', {}, good.cert],
  ])('%s: the CA of the options and of the config disagree, nothing is sent', async (code, change, ca) => {
    const hook = loopback();
    const result = await runNode({ ...NODE_SAMPLE, url: 'https://node.test:1/', ...change }, options({ ca, approve: hook.approve }));
    expect(result).toMatchObject({ outcome: 'no_data', error: { code, params: { field: 'ca' } } });
    expect(hook.asked).toEqual([]);
  });
  it('a CA is for an https url: refused when it is saved and when it runs', async () => {
    const bad = { ...NODE_SAMPLE, ca: { secret: 'node-ca' } };
    expect(nodeConfigProblem(bad)).toMatchObject({ code: 'config_invalid', params: { field: 'ca' } });
    expect((await runNode(bad, options({ ca: good.cert }))).error).toMatchObject({ code: 'config_invalid', params: { field: 'ca' } });
  });

  it.each([
    ['the configured CA', good, good.cert, undefined],
    ['another CA', good, testCertificate({ dns: ['node.test'] }).cert, 'tls_verify_failed'],
    ['no CA: the built-in roots do not know it', good, null, 'tls_verify_failed'],
    ['a certificate of another name', testCertificate({ dns: ['other.test'] }), 'own', 'tls_verify_failed'],
    ['a certificate of the dialled address only', testCertificate({ ips: ['127.0.0.1'] }), 'own', 'tls_verify_failed'],
    ['an expired certificate', testCertificate({ dns: ['node.test'], notAfter: new Date(Date.now() - 3_600_000) }), 'own', 'tls_verify_failed'],
  ])('%s', async (_name, certificate, ca, code) => {
    let heads = 0;
    const port = await serve((_head, s) => {
      heads += 1;
      s.end(body);
    }, certificate);
    const value = ca === 'own' ? certificate.cert : ca;
    const result = await runNode(secure(port, value), options({ ca: value }));
    if (code === undefined) expect(result.error).toBeNull();
    else {
      expect(result).toMatchObject({ outcome: 'fail', error: { code } });
      expect(heads).toBe(0);
    }
  });

  it('the process environment cannot switch the verification off', async () => {
    vi.stubEnv('NODE_TLS_REJECT_UNAUTHORIZED', '0');
    try {
      const port = await serve((_head, s) => s.end(body), good);
      expect((await runNode(config(port, '/metrics', 'https'), options())).error?.code).toBe('tls_verify_failed');
    } finally {
      vi.unstubAllEnvs();
    }
  });

  it('an address in the url is checked as an address of the certificate', async () => {
    const port = await serve((_head, s) => s.end(body), good);
    const ask = (host: string) => runNode(secure(port, good.cert, `https://${host}:${port}/`), options({ ca: good.cert }));
    expect((await ask('127.0.0.9')).error).toBeNull();
    // Dialled is 127.0.0.1 in both cases.
    expect((await ask('127.0.0.8')).error?.code).toBe('tls_verify_failed');
  });

  it('plain text instead of TLS fails as TLS', async () => {
    const port = await serve(() => undefined);
    const server = await listen((s) => s.end('HTTP/1.1 200 OK\r\nContent-Length: 0\r\n\r\n'));
    servers.push(server);
    expect((await runNode(config(server.port, '/metrics', 'https'), options())).error?.code).toBe('tls_failed');
    expect(port).toBeGreaterThan(0);
  });

  it('a bundle of several CA certificates over 8 KB is accepted', async () => {
    const bundle = Array.from({ length: 20 }, (_v, i) => testCertificate({ cn: `ca ${i}` }).cert).join('') + good.cert;
    expect(bundle.length).toBeGreaterThan(8192);
    const port = await serve((_head, s) => s.end(body), good);
    expect((await runNode(secure(port, bundle), options({ ca: bundle }))).error).toBeNull();
  });
});

describe('address approval', () => {
  it.each([
    ['a refusal', () => Promise.reject(new Error('10.0.0.1 is private: secret detail'))],
    ['a throw', () => { throw new Error('secret detail'); }],
    ['an empty answer', () => Promise.resolve('')],
    ['a name instead of an address', () => Promise.resolve('localhost')],
    ['nothing', () => Promise.resolve(undefined as unknown as string)],
  ])('%s: no connection, and the same code for all', async (_name, approve) => {
    const { result, sockets } = await clientSockets(() => runNode(config(9100), options({ approve })));
    expect(result).toMatchObject({ outcome: 'fail', error: { code: 'address_unavailable', params: {} } });
    expect(JSON.stringify(result)).not.toContain('detail');
    expect(sockets).toEqual([]);
  });

  it('an address as host is asked for as well', async () => {
    const hook = loopback();
    const port = await serve((_head, s) => s.end(http(200, scrape())));
    await runNode({ ...NODE_SAMPLE, url: `http://[::1]:${port}/` }, options({ approve: hook.approve }));
    expect(hook.asked).toEqual([{ host: '::1', port }]);
  });
});

describe('one deadline and abort for everything', () => {
  const never = new Promise<string>(() => undefined);
  const measure = async (work: () => Promise<{ error: { code: string } | null }>) => {
    const before = timers();
    const start = performance.now();
    const { result, sockets } = await clientSockets(work);
    return { code: result.error?.code, ms: performance.now() - start, open: sockets.filter((s) => !s.destroyed).length, timers: timers() - before };
  };
  const targets: readonly [string, () => Promise<{ port: number; scheme?: string; approve?: NodeOptions['approve'] }>][] = [
    ['an approval that ignores its signal', () => Promise.resolve({ port: 1, approve: () => never })],
    ['a server that accepts and is silent', async () => ({ port: await serve(() => undefined) })],
    ['a TLS handshake that never ends', async () => ({ port: await serve(() => undefined), scheme: 'https' })],
    ['a body that never ends', async () => ({ port: await serve((_h, s) => s.write('HTTP/1.1 200 OK\r\nContent-Length: 10\r\n\r\nm')) })],
    [
      'a body of one byte in 10 ms',
      async () => ({
        port: await serve((_h, s) => {
          s.write('HTTP/1.1 200 OK\r\nContent-Length: 100000\r\n\r\n');
          const drip = setInterval(() => (s.destroyed ? clearInterval(drip) : s.write('#')), 10).unref();
        }),
      }),
    ],
  ];
  it.each(targets)('%s: timeout', async (_name, make) => {
    const t = await make();
    const r = await measure(() => runNode(config(t.port, '/', t.scheme), options({ timeoutMs: 200, ...(t.approve ? { approve: t.approve } : {}) })));
    expect(r).toMatchObject({ code: 'timeout', open: 0 });
    expect(r.ms).toBeGreaterThan(190);
    expect(r.ms).toBeLessThan(900);
    if (!_name.includes('10 ms')) expect(r.timers).toBeLessThanOrEqual(0);
  });

  it.each(targets)('%s: abort', async (_name, make) => {
    const t = await make();
    const controller = new AbortController();
    setTimeout(() => controller.abort(), 60);
    const r = await measure(() =>
      runNode(config(t.port, '/', t.scheme), options({ timeoutMs: 20_000, signal: controller.signal, ...(t.approve ? { approve: t.approve } : {}) })),
    );
    expect(r).toMatchObject({ code: 'aborted', open: 0 });
    expect(r.ms).toBeLessThan(900);
  });

  it('an approval that answers after the deadline opens nothing', async () => {
    const server = await listen(() => undefined);
    servers.push(server);
    let late: Promise<string> = never;
    const approve = () => (late = new Promise((resolve) => setTimeout(() => resolve('127.0.0.1'), 150)));
    const r = await measure(() => runNode(config(server.port), options({ timeoutMs: 50, approve })));
    expect(r.code).toBe('timeout');
    await late;
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(server.connections()).toBe(0);
  });

  it('a signal that is already aborted sends nothing', async () => {
    const hook = loopback();
    const result = await runNode(config(9100), options({ signal: AbortSignal.abort(), approve: hook.approve }));
    expect(result).toMatchObject({ outcome: 'no_data', error: { code: 'aborted' } });
    expect(hook.asked).toEqual([]);
  });

  it('the approval and the certificate see one name, without the root dot', async () => {
    const certificate = testCertificate({ dns: ['node.test'] });
    const port = await serve((_head, s) => s.end(http(200, scrape())), certificate);
    const hook = loopback();
    const result = await runNode({ ...NODE_SAMPLE, url: `https://node.test.:${port}/`, ca: { secret: 'node-ca' } }, options({ ca: certificate.cert, approve: hook.approve }));
    expect(result.error).toBeNull();
    expect(hook.asked).toEqual([{ host: 'node.test', port }]);
  });

  it('leaves no listener on the signal of the caller', async () => {
    const port = await serve((_head, s) => s.end(http(200, scrape())));
    const controller = new AbortController();
    const add = vi.spyOn(controller.signal, 'addEventListener');
    const remove = vi.spyOn(controller.signal, 'removeEventListener');
    await run(port, { signal: controller.signal });
    expect(add).toHaveBeenCalledTimes(1);
    expect(remove.mock.calls[0]?.[1]).toBe(add.mock.calls[0]?.[1]);
  });

  it('a good run leaves no socket and no timer', async () => {
    const port = await serve((_head, s) => s.end(http(200, scrape())));
    const r = await measure(() => run(port));
    expect(r).toMatchObject({ code: undefined, open: 0, timers: 0 });
  });

  it('a closed port is refused', async () => {
    // Not a port that was just closed: another process of a busy machine can take it between close and dial.
    // TCP port 1 (tcpmux) is reserved: nothing listens there and an unprivileged process cannot bind it on Unix.
    expect((await run(1)).error?.code).toBe('connection_refused');
  });
});

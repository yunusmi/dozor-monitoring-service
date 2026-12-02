import type { SecureVersion, TLSSocket, TlsOptions } from 'node:tls';
import { createServer } from 'node:tls';
import { afterEach, describe, expect, it } from 'vitest';
import { createNetworkPolicy } from './policy.ts';
import { guardCertificateReader, identityError } from './connect.ts';
import { parseHost } from './host.ts';
import { type SslCheckConfig, type SslCheckOptions, type SslCheckResult, type SslReport, runSslCheck } from './ssl.ts';
import { DAY_MS, type TestCertificate, makeCertificate, makePki } from './testing/certs.ts';
import { FakeDns, ManualClock, MapDialer, PUBLIC, WWW, listen, listenRaw, makeEnv, openConnections, stopServers, waitFor } from './testing/fakes.ts';
import type { ProbeEnv } from './types.ts';

const now = Math.floor(Date.now() / 1000) * 1000;
const pki = makePki(now);

const CONFIG: SslCheckConfig = { host: 'www.example.com', port: 443, thresholds: { warning: 14, critical: 3 } };
const OPTIONS: SslCheckOptions = {
  timeoutMs: 3000,
  datesOf: 'chain',
  failOn: ['self_signed', 'untrusted', 'host_mismatch', 'tls_version_old'],
  minTlsVersion: 'TLSv1.2',
};

interface Setup {
  readonly config?: object;
  readonly options?: object;
  readonly server?: TlsOptions;
  readonly clock?: ProbeEnv['clock'];
  readonly zone?: ConstructorParameters<typeof FakeDns>[0];
  readonly onSni?: (name: string) => void;
}

async function checkWith(server: TlsOptions, setup: Setup = {}): Promise<SslCheckResult> {
  const sni: TlsOptions = {
    SNICallback: (name, done) => {
      setup.onSni?.(name);
      done(null);
    },
  };
  const tls = createServer({ ...server, ...setup.server, ...(setup.onSni === undefined ? {} : sni) }, (socket: TLSSocket) => {
    socket.on('error', () => undefined).resume();
  });
  tls.on('tlsClientError', () => undefined);
  const port = await listen(tls);
  const env = makeEnv({
    dialer: new MapDialer({ [`${WWW}:443`]: port }),
    dns: new FakeDns(setup.zone ?? { 'A www.example.com': [WWW] }),
    trust: { kind: 'custom', ca: [pki.root.cert] },
    ...(setup.clock === undefined ? {} : { clock: setup.clock }),
  });
  return runSslCheck(env, { ...CONFIG, ...setup.config }, { ...OPTIONS, ...setup.options });
}

const check = (leaf: TestCertificate, setup: Setup = {}): Promise<SslCheckResult> => checkWith({ cert: leaf.cert, key: leaf.key }, setup);

function report(result: SslCheckResult): SslReport {
  if (result.kind !== 'certificate') throw new Error(`no report: ${JSON.stringify(result)}`);
  return result;
}

const kinds = (result: SslReport): readonly string[] => result.issues.map((issue) => issue.kind);

afterEach(stopServers);

describe('report', () => {
  it('a good certificate: chain, dates, names, version, phases', async () => {
    const names: string[] = [];
    const leaf = pki.issue({ cn: 'gateway', dns: ['www.example.com', '*.example.org'], ips: [[8, 8, 8, 8]], notAfter: now + 75 * DAY_MS + 5000 });
    const result = report(await check(leaf, { onSni: (name) => names.push(name) }));
    expect(result).toMatchObject({ ok: true, error: null, level: 'ok', daysLeft: 75, hostMatches: true, trusted: true, tlsVersion: 'TLSv1.3', issues: [] });
    expect(result.chain.map((c) => c.subject)).toEqual(['CN=gateway', 'CN=Dozor Test Root']);
    expect(result.chain[0]).toMatchObject({
      issuer: 'CN=Dozor Test Root', altNames: ['www.example.com', '*.example.org', '8.8.8.8'], validFromMs: now - DAY_MS, validToMs: now + 75 * DAY_MS + 5000,
      daysLeft: 75, level: 'ok', selfSigned: false,
    });
    expect(result.chain[1]).toMatchObject({ selfSigned: true });
    expect(result.phases.tcp).not.toBeNull();
    expect(result.phases.tls).not.toBeNull();
    expect(names).toEqual(['www.example.com']);
    await waitFor(() => openConnections() === 0, 'the connection is closed');
  });

  it.each([
    ['15 days', 15 * DAY_MS, 'ok', 15], ['exactly 14 days', 14 * DAY_MS, 'ok', 14], ['a second under 14 days', 14 * DAY_MS - 1000, 'warning', 13],
    ['exactly 3 days', 3 * DAY_MS, 'warning', 3], ['a second under 3 days', 3 * DAY_MS - 1000, 'critical', 2], ['now', 0, 'critical', 0],
  ])('thresholds: %s left', async (_name, left, level, days) => {
    const clock = new ManualClock();
    clock.epoch = now;
    const result = report(await check(pki.issue({ notBefore: now - 30 * DAY_MS, notAfter: now + left }), { clock, options: { failOn: [] } }));
    expect(result).toMatchObject({ level, daysLeft: days, ok: level === 'ok', error: level === 'ok' ? null : { key: `checks.ssl.${level}` } });
  });

  it('a certificate is valid through its last second and expired in the next one', async () => {
    const clock = new ManualClock();
    const leaf = pki.issue({ notBefore: now - 30 * DAY_MS, notAfter: now + 60_000 });
    clock.epoch = now + 60_999;
    expect(kinds(report(await check(leaf, { clock })))).not.toContain('expired');
    clock.epoch = now + 61_000;
    expect(kinds(report(await check(leaf, { clock })))).toContain('expired');
  });

  it.each([
    ['NaN warning', { warning: Number.NaN, critical: 3 }], ['text', { warning: '14', critical: 3 }], ['missing critical', { warning: 14 }], ['NaN critical', { warning: 14, critical: Number.NaN }],
  ])('broken thresholds are not a success: %s', async (_name, thresholds) => {
    const result = report(await check(pki.issue({}), { config: { thresholds } }));
    expect(result).toMatchObject({ ok: false, level: 'no_data' });
  });

  it('no critical level: the warning still works', async () => {
    const result = report(await check(pki.issue({ notAfter: now + DAY_MS * 2 + 5000 }), { config: { thresholds: { warning: 14, critical: null } } }));
    expect(result).toMatchObject({ ok: false, level: 'warning' });
  });
});

describe('bad certificates are reported, not thrown', () => {
  it('expired: negative days, always a failure', async () => {
    const leaf = pki.issue({ notBefore: now - 10 * DAY_MS, notAfter: now - 2 * DAY_MS });
    const result = report(await check(leaf, { options: { failOn: [] }, config: { thresholds: { warning: -100, critical: null } } }));
    expect(result).toMatchObject({ ok: false, level: 'ok', error: { key: 'checks.ssl.expired', params: { certificate: 0 } }, trusted: false, hostMatches: true });
    expect(result.daysLeft).toBeLessThan(0);
    expect(kinds(result)).toEqual(['expired']);
  });

  it('not yet valid: always a failure', async () => {
    const result = report(await check(pki.issue({ notBefore: now + DAY_MS, notAfter: now + 90 * DAY_MS }), { options: { failOn: [] } }));
    expect(result).toMatchObject({ ok: false, error: { key: 'checks.ssl.not_yet_valid' } });
    expect(kinds(result)).toEqual(['not_yet_valid']);
  });

  it('self-signed', async () => {
    const own = makeCertificate({ cn: 'own', dns: ['www.example.com'], notBefore: now - DAY_MS, notAfter: now + 90 * DAY_MS });
    const strict = report(await check(own));
    expect(strict).toMatchObject({ ok: false, trusted: false, error: { key: 'checks.ssl.self_signed', text: 'DEPTH_ZERO_SELF_SIGNED_CERT' } });
    expect(strict.chain).toHaveLength(1);
    expect(strict.chain[0]).toMatchObject({ selfSigned: true });
    expect(report(await check(own, { options: { failOn: [] } }))).toMatchObject({ ok: true, trusted: false });
  });

  it('of an unknown authority', async () => {
    const foreign = makePki(now, 'Foreign Root');
    const result = report(await check(foreign.issue({})));
    expect(result).toMatchObject({ ok: false, trusted: false, error: { key: 'checks.ssl.untrusted' } });
    const withRoot = foreign.issue({});
    const full = report(await checkWith({ cert: withRoot.cert + foreign.root.cert, key: withRoot.key }));
    expect(kinds(full)).toEqual(['self_signed']);
    expect(full.chain).toHaveLength(2);
  });

  it('for another name', async () => {
    const leaf = pki.issue({ dns: ['other.example.com', '*.www.example.com'] });
    expect(report(await check(leaf))).toMatchObject({ ok: false, hostMatches: false, trusted: true, error: { key: 'checks.ssl.host_mismatch' } });
    expect(report(await check(leaf, { options: { failOn: ['untrusted'] } }))).toMatchObject({ ok: true, hostMatches: false, issues: [{ kind: 'host_mismatch' }] });
  });

  it('a wildcard and an address are matched', async () => {
    expect(report(await check(pki.issue({ dns: ['*.example.com'] })))).toMatchObject({ ok: true, hostMatches: true });
    expect(report(await check(pki.issue({ dns: [], ips: [[93, 184, 215, 14]] }), { config: { host: WWW } }))).toMatchObject({ ok: true, hostMatches: true });
    expect(report(await check(pki.issue({}), { config: { host: WWW } }))).toMatchObject({ ok: false, hostMatches: false });
  });

  it('several problems at once are all listed', async () => {
    const own = makeCertificate({ cn: 'own', dns: ['x.example.com'], notBefore: now - 9 * DAY_MS, notAfter: now - DAY_MS });
    const result = report(await check(own, { server: { maxVersion: 'TLSv1.2' }, options: { minTlsVersion: 'TLSv1.3' } }));
    expect(kinds(result)).toEqual(expect.arrayContaining(['expired', 'self_signed', 'host_mismatch', 'tls_version_old']));
  });

  it('an expired or soon expiring intermediate counts when the whole chain is watched', async () => {
    const chainOf = (notAfter: number) => {
      const middle = makeCertificate({ cn: 'Middle', notBefore: now - 30 * DAY_MS, notAfter, ca: true, issuer: pki.root });
      const leaf = pki.issue({ issuer: middle });
      return { cert: leaf.cert + middle.cert, key: leaf.key };
    };
    const soon = chainOf(now + 2 * DAY_MS + 5000);
    expect(report(await checkWith(soon))).toMatchObject({ ok: false, level: 'critical', daysLeft: 2, chain: [{ level: 'ok' }, { level: 'critical' }, { level: 'ok' }] });
    expect(report(await checkWith(soon, { options: { datesOf: 'leaf' } }))).toMatchObject({ ok: true, level: 'ok' });

    const expired = chainOf(now - DAY_MS);
    expect(report(await checkWith(expired))).toMatchObject({ ok: false, error: { key: 'checks.ssl.expired', params: { certificate: 1 } } });
    // OpenSSL does not accept the chain either, that is still reported
    const leafOnly = report(await checkWith(expired, { options: { datesOf: 'leaf' } }));
    expect(leafOnly).toMatchObject({ ok: false, trusted: false, error: { key: 'checks.ssl.untrusted', text: 'CERT_HAS_EXPIRED' } });
  });

  it('a chain that is too long is not walked to the end and is a failure', async () => {
    let issuer = pki.root;
    const pems: string[] = [];
    for (let i = 0; i < 11; i += 1) {
      issuer = makeCertificate({ cn: `Middle ${i}`, notBefore: now - DAY_MS, notAfter: now + 90 * DAY_MS, ca: true, issuer });
      pems.unshift(issuer.cert);
    }
    const leaf = pki.issue({ issuer });
    const result = report(await checkWith({ cert: leaf.cert + pems.join(''), key: leaf.key }));
    expect(result.chain).toHaveLength(10);
    expect(result).toMatchObject({ ok: false, error: { key: 'checks.ssl.chain_too_long' } });
  });

  it('a certificate with very many names is bounded', async () => {
    const leaf = pki.issue({ dns: ['www.example.com', ...Array.from({ length: 300 }, (_, i) => `host-${i}.example.com`)] });
    expect(report(await check(leaf)).chain[0]?.altNames).toHaveLength(100);
  });

  it('names with a comma or a quote are one name', async () => {
    const leaf = pki.issue({ dns: ['www.example.com', 'a, DNS:evil.example.com', 'b"c', 'last.example.com'] });
    const result = report(await check(leaf));
    expect(result.chain[0]?.altNames).toEqual(['www.example.com', 'a, DNS:evil.example.com', 'b"c', 'last.example.com']);
    expect(result).toMatchObject({ ok: true, hostMatches: true });
    expect(report(await check(leaf, { config: { host: 'evil.example.com' }, zone: { 'A evil.example.com': [WWW] } }))).toMatchObject({ ok: false, hostMatches: false });
  });

  it('dates far in the future are read', async () => {
    expect(report(await check(pki.issue({ notAfter: Date.UTC(9999, 11, 31) })))).toMatchObject({ ok: true, level: 'ok' });
  });
});

describe('names Node cannot parse', () => {
  const host = parseHost('www.example.com');
  it.each(['DNS:"a', 'DNS:"a\\x41"', 'DNS:"a" b', 'DNS:"\\u12"', '"'])('%s is an error and not an exception', (subjectaltname) => {
    if (host === null) throw new Error('host');
    const certificate = { subject: { CN: 'x' }, subjectaltname } as unknown as Parameters<typeof identityError>[1];
    expect(identityError(host, certificate)).toBeInstanceOf(Error);
  });
});

describe('a certificate Node cannot read', () => {
  // Node reads the certificate inside the event of the handshake; the guard turns an exception there into a closed connection.
  const socketThatThrows = (thrown: unknown) => {
    const destroyed: unknown[] = [];
    const socket = {
      getPeerCertificate: (): never => {
        throw thrown;
      },
      destroy: (error?: Error) => {
        destroyed.push(error);
        return socket;
      },
    };
    return { socket, destroyed };
  };

  it.each([[true], [false], [undefined]])('getPeerCertificate(%s) fails closed: no names, connection destroyed', (detailed) => {
    const { socket, destroyed } = socketThatThrows(Object.assign(new SyntaxError('bad info access'), { code: 'ERR_X' }));
    guardCertificateReader(socket as unknown as Parameters<typeof guardCertificateReader>[0]);
    const read = socket.getPeerCertificate as (detailed?: boolean) => object;
    const certificate = detailed === undefined ? read() : read(detailed);
    expect(Object.keys(certificate)).toEqual([]);
    expect(destroyed).toHaveLength(1);
    expect(destroyed[0]).toBeInstanceOf(SyntaxError);
    // no names: the host never matches
    const host = parseHost('www.example.com');
    if (host === null) throw new Error('host');
    expect(identityError(host, certificate as Parameters<typeof identityError>[1])).toBeInstanceOf(Error);
  });

  it('something that is not an error is turned into one', () => {
    const { socket, destroyed } = socketThatThrows('a string');
    guardCertificateReader(socket as unknown as Parameters<typeof guardCertificateReader>[0]);
    (socket.getPeerCertificate as () => object)();
    expect(destroyed[0]).toMatchObject({ code: 'ERR_NO_CERTIFICATE' });
  });

  it('a readable certificate is passed through unchanged', () => {
    const certificate = { subject: { CN: 'x' } };
    const socket = { getPeerCertificate: () => certificate, destroy: () => socket };
    guardCertificateReader(socket as unknown as Parameters<typeof guardCertificateReader>[0]);
    expect(socket.getPeerCertificate()).toBe(certificate);
  });
});

describe('TLS version', () => {
  it.each<readonly [SecureVersion, 'TLSv1.2' | 'TLSv1.3', boolean]>([
    ['TLSv1', 'TLSv1.2', false], ['TLSv1.1', 'TLSv1.2', false], ['TLSv1.2', 'TLSv1.2', true], ['TLSv1.2', 'TLSv1.3', false], ['TLSv1.3', 'TLSv1.3', true],
  ])('a %s server with the minimum %s', async (version, minTlsVersion, ok) => {
    const leaf = pki.issue({});
    const server = { minVersion: 'TLSv1', maxVersion: version, ...(version < 'TLSv1.2' ? { ciphers: 'DEFAULT@SECLEVEL=0' } : {}) } as const;
    const result = report(await check(leaf, { server, options: { minTlsVersion } }));
    expect(result).toMatchObject({ tlsVersion: version, ok, issues: ok ? [] : [{ kind: 'tls_version_old' }] });
  });

  it('a server that asks for a client certificate is reported all the same', async () => {
    const leaf = pki.issue({});
    expect(report(await check(leaf, { server: { requestCert: true, rejectUnauthorized: true, ca: pki.root.cert } }))).toMatchObject({ ok: true });
  });
});

describe('no report', () => {
  const raw = async (answer: string | Buffer | null, options: object = {}) => {
    const port = await listenRaw((socket) => void socket.once('data', () => (answer === null ? undefined : socket.end(answer))));
    const env = makeEnv({ dialer: new MapDialer({ [`${WWW}:443`]: port }), dns: new FakeDns({ 'A www.example.com': [WWW] }) });
    return runSslCheck(env, CONFIG, { ...OPTIONS, ...options });
  };

  it.each<readonly [string, string | Buffer]>([
    ['plain HTTP', 'HTTP/1.1 400 Bad Request\r\n\r\n'], ['an SMTP greeting', '220 mail ESMTP\r\n'], ['garbage', Buffer.alloc(500, 0x16)], ['a cut record', Buffer.from([0x16, 3, 3, 1, 0, 2, 0])], ['nothing', ''],
  ])('malformed TLS is a failure: %s', async (_name, answer) => {
    expect(await raw(answer)).toMatchObject({ kind: 'failed', ok: false, cause: 'network_error', phases: { tls: null } });
  });

  it('a silent server ends at the timeout, a cancelled check is not a failure', async () => {
    expect(await raw(null, { timeoutMs: 100 })).toMatchObject({ kind: 'failed', cause: 'timeout', error: { text: 'timeout 100 ms' } });
    const controller = new AbortController();
    setTimeout(() => controller.abort(), 50);
    expect(await raw(null, { signal: controller.signal })).toEqual({ kind: 'cancelled' });
    await waitFor(() => openConnections() === 0, 'the connections are closed');
  });

  it('a refused connection', async () => {
    const env = makeEnv({ dialer: new MapDialer({}), dns: new FakeDns({ 'A www.example.com': [WWW] }) });
    expect(await runSslCheck(env, CONFIG, OPTIONS)).toMatchObject({ kind: 'failed', error: { text: 'ECONNREFUSED' } });
  });
});

describe('SSRF guard', () => {
  it.each<readonly [string, object, string]>([
    ['loopback', { host: '127.0.0.1' }, 'address_forbidden'], ['a decimal address', { host: '2130706433' }, 'address_forbidden'],
    ['a mapped address', { host: '::ffff:10.0.0.1' }, 'address_forbidden'], ['a bracketed address', { host: '[::1]' }, 'address_forbidden'],
    ['a name of the inner network', { host: 'inner.example.com' }, 'address_forbidden'], ['a zone id', { host: 'fe80::1%eth0' }, 'host_invalid'],
    ['a URL', { host: 'https://www.example.com' }, 'host_invalid'], ['a host with a port', { host: 'www.example.com:443' }, 'host_invalid'],
    ['no host', { host: undefined }, 'host_invalid'], ['a forbidden port', { port: 25 }, 'port_forbidden'], ['port zero', { port: 0 }, 'config_invalid'],
    ['port NaN', { port: Number.NaN }, 'config_invalid'], ['port as text', { port: '443' }, 'config_invalid'], ['no thresholds', { thresholds: undefined }, 'config_invalid'],
  ])('%s', async (_name, config, reason) => {
    const dialer = new MapDialer({});
    const env = makeEnv({ dialer, policy: createNetworkPolicy({ ...PUBLIC, ports: [443] }), dns: new FakeDns({ 'A www.example.com': [WWW], 'A inner.example.com': ['192.168.1.1'] }) });
    expect(await runSslCheck(env, { ...CONFIG, ...config }, OPTIONS)).toMatchObject({ kind: 'refused', ok: false, reason, hop: 0 });
    expect(dialer.dialled).toEqual([]);
  });

  it.each<readonly [string, object]>([
    ['timeout', { timeoutMs: Number.NaN }], ['datesOf', { datesOf: undefined }], ['failOn', { failOn: undefined }], ['unknown failOn', { failOn: ['anything'] }],
    ['minTlsVersion', { minTlsVersion: undefined }], ['timeout', { timeoutMs: 600_001 }],
  ])('malformed options are refused: %s', async (_name, options) => {
    expect(await runSslCheck(makeEnv(), CONFIG, { ...OPTIONS, ...options })).toMatchObject({ kind: 'refused', ok: false, reason: 'config_invalid' });
  });

  it('rebinding: one resolution, the checked address is dialled', async () => {
    const result = await check(pki.issue({}), { zone: { 'A www.example.com': { sequence: [[WWW], ['127.0.0.1']] } } });
    expect(result).toMatchObject({ kind: 'certificate', ok: true });
  });
});

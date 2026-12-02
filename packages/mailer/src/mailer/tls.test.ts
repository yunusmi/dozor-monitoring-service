import { X509Certificate } from 'node:crypto';
import net from 'node:net';
import tls from 'node:tls';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { testConfig, testMessage } from '../testing/config.ts';
import { startFakeSmtp, type FakeSmtp, type FakeSmtpOptions } from '../testing/fake-smtp.ts';
import { startScripted } from '../testing/scripted-smtp.ts';
import { makeTlsMaterial, type TlsMaterial } from '../testing/tls-material.ts';
import type { MailerConfig } from './config.ts';
import { MailerError } from './errors.ts';
import { createMailer, secret, type Mailer } from './index.ts';

const servers: FakeSmtp[] = [];
const mailers: Mailer[] = [];

async function server(options: FakeSmtpOptions): Promise<FakeSmtp> {
  const s = await startFakeSmtp(options);
  servers.push(s);
  return s;
}

afterEach(async () => {
  await Promise.all(mailers.splice(0).map((m) => m.close()));
  await Promise.all(servers.splice(0).map((s) => s.close()));
});

function mailer(config: MailerConfig, resolve?: (host: string) => Promise<string>): Mailer {
  const m = createMailer(config, resolve === undefined ? {} : { resolve });
  mailers.push(m);
  return m;
}

async function failure(promise: Promise<unknown>): Promise<MailerError> {
  try {
    await promise;
  } catch (error) {
    if (error instanceof MailerError) return error;
    throw error;
  }
  throw new Error('expected the send to fail');
}

const LOOPBACK = [{ ip: [127, 0, 0, 1] as const }];
const material = (): TlsMaterial => makeTlsMaterial({ altNames: LOOPBACK });

describe('the generated test certificate', () => {
  it('is a certificate Node can read, with the names it was given', () => {
    const m = makeTlsMaterial({ altNames: [{ dns: 'mail.example.test' }, { ip: [127, 0, 0, 1] }] });
    const cert = new X509Certificate(m.cert);
    expect(cert.checkHost('mail.example.test')).toBe('mail.example.test');
    expect(cert.checkIP('127.0.0.1')).toBe('127.0.0.1');
    expect(cert.checkHost('other.example.test')).toBeUndefined();
    expect(cert.verify(cert.publicKey)).toBe(true);
  });
});

describe('TLS from the first byte', () => {
  it('sends over TLS to a server whose certificate is trusted and names the address', async () => {
    const m = material();
    const fake = await server({ implicitTls: m, auth: { user: 'u', pass: 'p' } });
    const config = testConfig(fake.port, { tlsMode: 'tls', tlsCa: m.cert, auth: { user: 'u', password: secret('p') } });
    await mailer(config).send(testMessage());
    expect(fake.messages).toHaveLength(1);
    expect(fake.messages[0]?.secure).toBe(true);
    expect(fake.authAttempts()).toBe(1);
    expect(fake.authOverPlain()).toBe(false);
  });

  it('refuses a certificate nobody trusts, and sends nothing, not even the credentials', async () => {
    const m = material();
    const fake = await server({ implicitTls: m, auth: { user: 'u', pass: 'p' } });
    const config = testConfig(fake.port, { tlsMode: 'tls', auth: { user: 'u', password: secret('p') } });
    const error = await failure(mailer(config).send(testMessage()));
    expect(error).toMatchObject({ code: 'tls_failed', outcome: 'permanent', stage: 'connect' });
    expect(fake.messages).toHaveLength(0);
    expect(fake.commands).toEqual([]);
  });

  it('refuses a certificate trusted through another CA', async () => {
    const fake = await server({ implicitTls: material() });
    const config = testConfig(fake.port, { tlsMode: 'tls', tlsCa: makeTlsMaterial({ altNames: LOOPBACK }).cert });
    expect(await failure(mailer(config).send(testMessage()))).toMatchObject({ code: 'tls_failed', outcome: 'permanent' });
    expect(fake.messages).toHaveLength(0);
  });

  it('refuses an expired certificate', async () => {
    const m = makeTlsMaterial({ altNames: LOOPBACK, notBefore: new Date(Date.now() - 3 * 86_400_000), notAfter: new Date(Date.now() - 86_400_000) });
    const fake = await server({ implicitTls: m });
    const config = testConfig(fake.port, { tlsMode: 'tls', tlsCa: m.cert });
    expect(await failure(mailer(config).send(testMessage()))).toMatchObject({ code: 'tls_failed', outcome: 'permanent' });
  });

  it('refuses a certificate for another name (the IP address is not in it)', async () => {
    const m = makeTlsMaterial({ altNames: [{ dns: 'other.example.test' }] });
    const fake = await server({ implicitTls: m });
    const config = testConfig(fake.port, { tlsMode: 'tls', tlsCa: m.cert });
    expect(await failure(mailer(config).send(testMessage()))).toMatchObject({ code: 'tls_failed', outcome: 'permanent' });
    expect(fake.messages).toHaveLength(0);
  });

  it('a host name is resolved by the mailer and the certificate is checked against that name, not the address', async () => {
    const good = makeTlsMaterial({ altNames: [{ dns: 'mail.example.test' }] });
    const fake = await server({ implicitTls: good });
    const config = testConfig(fake.port, { host: 'mail.example.test', tlsMode: 'tls', tlsCa: good.cert });
    const resolved: string[] = [];
    await mailer(config, (host) => {
      resolved.push(host);
      return Promise.resolve('127.0.0.1');
    }).send(testMessage());
    expect(resolved).toEqual(['mail.example.test']);
    expect(fake.messages).toHaveLength(1);

    const wrong = makeTlsMaterial({ altNames: [{ dns: 'evil.example.test' }, { ip: [127, 0, 0, 1] }] });
    const other = await server({ implicitTls: wrong });
    const bad = testConfig(other.port, { host: 'mail.example.test', tlsMode: 'tls', tlsCa: wrong.cert });
    expect(await failure(mailer(bad, () => Promise.resolve('127.0.0.1')).send(testMessage()))).toMatchObject({ code: 'tls_failed' });
    expect(other.messages).toHaveLength(0);
  });

  it('a plain-text server on a TLS port fails and nothing readable goes to it', async () => {
    const fake = await server({});
    const config = testConfig(fake.port, { tlsMode: 'tls' });
    const error = await failure(mailer(config).send(testMessage({ text: 'leak-body' })));
    expect(error.outcome).not.toBe('unknown');
    expect(fake.messages).toHaveLength(0);
    expect(fake.commands).toEqual([]);
  });
});

describe('the TLS connection itself', () => {
  /** A bare TLS server on loopback; what it does with the connection is the test. */
  async function bare(options: tls.TlsOptions, use: (socket: tls.TLSSocket) => void, run: (port: number, errors: string[]) => Promise<void>): Promise<void> {
    const errors: string[] = [];
    const s = tls.createServer(options, (socket) => {
      socket.on('error', () => undefined);
      use(socket);
    });
    s.on('tlsClientError', (error: Error) => void errors.push(error.message));
    await new Promise<void>((resolve) => s.listen(0, '127.0.0.1', resolve));
    const address = s.address();
    try {
      await run(typeof address === 'object' && address !== null ? address.port : 0, errors);
    } finally {
      await new Promise<void>((resolve) => s.close(() => resolve()));
    }
  }

  it('TLS 1.1 is refused', async () => {
    const m = material();
    await bare({ key: m.key, cert: m.cert, minVersion: 'TLSv1', maxVersion: 'TLSv1.1', ciphers: 'DEFAULT@SECLEVEL=0' }, () => undefined, async (port) => {
      // The server itself can speak it: a client that allows it connects.
      const old = tls.connect({ host: '127.0.0.1', port, ca: m.cert, minVersion: 'TLSv1.1', maxVersion: 'TLSv1.1', ciphers: 'DEFAULT@SECLEVEL=0' });
      const protocol = await new Promise((resolve) => {
        old.once('secureConnect', () => resolve(old.getProtocol()));
        old.once('error', (error) => resolve(error));
      });
      old.destroy();
      expect(protocol).toBe('TLSv1.1');
      const error = await failure(mailer(testConfig(port, { tlsMode: 'tls', tlsCa: m.cert })).send(testMessage()));
      expect(error).toMatchObject({ code: 'tls_failed', outcome: 'permanent', stage: 'connect', scope: 'server' });
    });
  });

  it('a reset right after the handshake, and a closed one, are temporary and leave nothing unhandled', async () => {
    const m = material();
    for (const end of [(s: tls.TLSSocket) => void s.destroy(), (s: tls.TLSSocket) => void s.end()]) {
      await bare({ key: m.key, cert: m.cert }, end, async (port) => {
        const error = await failure(mailer(testConfig(port, { tlsMode: 'tls', tlsCa: m.cert })).send(testMessage()));
        expect(error).toMatchObject({ code: 'connection_failed', outcome: 'temporary', stage: 'connect' });
      });
    }
  });

  it('the own CA is added to the built-in roots, the name is checked, sessions are not reused', async () => {
    const m = material();
    const spy = vi.spyOn(tls, 'connect');
    try {
      const fake = await server({ implicitTls: m });
      await mailer(testConfig(fake.port, { tlsMode: 'tls', tlsCa: m.cert })).send(testMessage());
      const options: unknown = spy.mock.calls[0]?.[0];
      expect(options).toMatchObject({ rejectUnauthorized: true, minVersion: 'TLSv1.2', host: '127.0.0.1', ca: [...tls.rootCertificates, m.cert] });
      for (const key of ['session', 'servername', 'checkServerIdentity', 'secureContext']) expect(options).not.toHaveProperty(key);
      spy.mockClear();
      await failure(mailer(testConfig(fake.port, { tlsMode: 'tls' })).send(testMessage()));
      expect(spy.mock.calls[0]?.[0]).not.toHaveProperty('ca');
    } finally {
      spy.mockRestore();
    }
  });

  it('the server is told the configured name (SNI), never an address', async () => {
    const named = makeTlsMaterial({ altNames: [{ dns: 'mail.example.test' }, { ip: [127, 0, 0, 1] }] });
    const names: unknown[] = [];
    const use = (socket: tls.TLSSocket): void => {
      names.push(socket.servername);
      socket.destroy();
    };
    await bare({ key: named.key, cert: named.cert }, use, async (port) => {
      await failure(mailer(testConfig(port, { host: 'mail.example.test', tlsMode: 'tls', tlsCa: named.cert }), () => Promise.resolve('127.0.0.1')).send(testMessage()));
      await failure(mailer(testConfig(port, { tlsMode: 'tls', tlsCa: named.cert })).send(testMessage()));
    });
    expect(names).toEqual(['mail.example.test', false]);
  });

  it('a CA that cannot be read is a failure of the server side, and nothing hangs', async () => {
    const fake = await server({ implicitTls: material() });
    const broken = '-----BEGIN CERTIFICATE-----\nAAAA\n-----END CERTIFICATE-----\n';
    const error = await failure(mailer(testConfig(fake.port, { tlsMode: 'tls', tlsCa: broken })).send(testMessage()));
    expect(error).toMatchObject({ code: 'tls_failed', outcome: 'permanent', scope: 'server', stage: 'connect' });
  });

  it('large bodies are complete before the answer counts, over TLS too', async () => {
    const m = material();
    const limits = { maxConcurrentSends: 1, maxServerResponseBytes: 4096, maxBodyBytes: 1_000_000 };
    const timeouts = { totalTimeoutMs: 30_000, connectTimeoutMs: 10_000, greetingTimeoutMs: 10_000, idleTimeoutMs: 10_000, closeTimeoutMs: 10_000 };
    for (const mode of ['tls', 'starttls'] as const) {
      const scripted = await startScripted(mode === 'tls' ? { implicitTls: m } : { startTls: m, extensions: ['STARTTLS'] });
      try {
        const sender = mailer(testConfig(scripted.port, { tlsMode: mode, tlsCa: m.cert, limits, timeouts }));
        for (let i = 0; i < 3; i++) await sender.send(testMessage({ text: 'y'.repeat(700_000), html: undefined, messageId: `<big-${i}@dozor.example.test>` }));
        expect(scripted.accepted()).toBe(3);
      } finally {
        await scripted.close();
      }
    }
  });

  it('every TLS socket is closed when send returns, also while the handshake hangs', async () => {
    const opened: net.Socket[] = [];
    const connect = net.connect.bind(net);
    const spy = vi.spyOn(net, 'connect').mockImplementation((...args: Parameters<typeof net.connect>) => {
      const socket = connect(...args);
      opened.push(socket);
      return socket;
    });
    try {
      const silent = await server({ raw: () => undefined });
      const timeouts = { totalTimeoutMs: 400, connectTimeoutMs: 300, greetingTimeoutMs: 300, idleTimeoutMs: 300, closeTimeoutMs: 100 };
      expect(await failure(mailer(testConfig(silent.port, { tlsMode: 'tls', timeouts })).send(testMessage()))).toMatchObject({ code: 'timeout', outcome: 'temporary' });
      expect(opened.map((s) => s.closed)).toEqual([true]);
    } finally {
      spy.mockRestore();
    }
  });
});

describe('STARTTLS is required, never optional', () => {
  it('upgrades, then authenticates and sends over TLS', async () => {
    const m = material();
    const fake = await server({ startTls: m, auth: { user: 'u', pass: 'p' } });
    const config = testConfig(fake.port, { tlsMode: 'starttls', tlsCa: m.cert, auth: { user: 'u', password: secret('p') } });
    await mailer(config).send(testMessage());
    expect(fake.messages[0]?.secure).toBe(true);
    expect(fake.authOverPlain()).toBe(false);
    const order = fake.commands.map((c) => c.split(' ')[0]);
    expect(order.indexOf('STARTTLS')).toBeGreaterThan(-1);
    expect(order.indexOf('STARTTLS')).toBeLessThan(order.indexOf('AUTH'));
    expect(order.indexOf('AUTH')).toBeLessThan(order.indexOf('MAIL'));
  });

  const downgrades: Array<[string, FakeSmtpOptions]> = [
    ['the server does not offer STARTTLS (stripped by a middlebox)', { auth: { user: 'u', pass: 'p' } }],
    ['the server offers STARTTLS and refuses it with 454', { startTlsRefusal: '454 TLS not available', auth: { user: 'u', pass: 'p' } }],
    ['the server offers STARTTLS and refuses it with 502', { startTlsRefusal: '502 not implemented', auth: { user: 'u', pass: 'p' } }],
    ['the server says 220 and then stays plain', { startTlsRefusal: '220 ready', auth: { user: 'u', pass: 'p' } }],
  ];
  it.each(downgrades)('fails closed when %s: no credentials, no MAIL FROM, no body', async (_name, options) => {
    const fake = await server(options);
    const config = testConfig(fake.port, { tlsMode: 'starttls', auth: { user: 'u', password: secret('p') } });
    const error = await failure(mailer(config).send(testMessage({ text: 'leak-body' })));
    expect(error.outcome).not.toBe('unknown');
    expect(error.stage).toBe('connect');
    expect(fake.authAttempts()).toBe(0);
    expect(fake.authOverPlain()).toBe(false);
    expect(fake.commands.some((c) => /^(MAIL|RCPT|DATA|AUTH)/i.test(c))).toBe(false);
    expect(fake.messages).toHaveLength(0);
  });

  it('is not even asked for when the server does not offer it: the failure is about the server, for good', async () => {
    const fake = await server({});
    const error = await failure(mailer(testConfig(fake.port, { tlsMode: 'starttls' })).send(testMessage()));
    expect(error).toMatchObject({ code: 'tls_failed', outcome: 'permanent', scope: 'server', stage: 'connect' });
    expect(fake.commands).toEqual(['EHLO mailer.dozor.example.test']);
  });

  it.each([
    ['454', 'temporary', 454],
    ['421', 'temporary', 421],
    ['503', 'temporary', 503],
    ['502', 'permanent', 502],
    ['554', 'permanent', 554],
  ] as const)('STARTTLS answered %s is %s: the server, not the message, is at fault', async (line, outcome, smtpStatus) => {
    const fake = await server({ startTlsRefusal: `${line} no TLS` });
    const error = await failure(mailer(testConfig(fake.port, { tlsMode: 'starttls' })).send(testMessage()));
    expect(error).toMatchObject({ code: 'tls_failed', outcome, smtpStatus, scope: 'server', stage: 'connect' });
  });

  it.each(['250 ok', '334 go', '354 go', 'garbage'])('STARTTLS answered %j does not start TLS and is temporary', async (line) => {
    const fake = await server({ startTlsRefusal: line });
    const error = await failure(mailer(testConfig(fake.port, { tlsMode: 'starttls' })).send(testMessage()));
    expect(error).toMatchObject({ code: 'protocol_error', outcome: 'temporary', stage: 'connect' });
    expect(fake.commands.filter((c) => !/^EHLO|^STARTTLS/.test(c))).toEqual([]);
  });

  it.each(['250 injected\r\n', '250-injected\r\n250 AUTH PLAIN\r\n', '2', '\r\n'])('plain text injected after the answer to STARTTLS (%j) ends the dialogue', async (injected) => {
    const m = material();
    const scripted = await startScripted({ extensions: ['STARTTLS'], answers: { starttls: `220 ready\r\n${injected}` }, startTls: m });
    try {
      const config = testConfig(scripted.port, { tlsMode: 'starttls', tlsCa: m.cert, auth: { user: 'u', password: secret('p') } });
      expect(await failure(mailer(config).send(testMessage()))).toMatchObject({ code: 'protocol_error', outcome: 'temporary', stage: 'connect' });
      expect(scripted.commands).toHaveLength(2);
    } finally {
      await scripted.close();
    }
  });

  it('what the server announced before TLS counts for nothing: AUTH only in plain text gets no credentials', async () => {
    const m = material();
    let helloes = 0;
    const raw = (socket: net.Socket): void => {
      socket.write('220 fake.test\r\n');
      const onText = (s: net.Socket) => (chunk: Buffer) => {
        const text = chunk.toString('latin1');
        if (/^EHLO/.test(text)) s.write(helloes++ === 0 ? '250-fake\r\n250-AUTH PLAIN LOGIN\r\n250 STARTTLS\r\n' : '250 fake\r\n');
        else if (text === 'STARTTLS\r\n') {
          s.write('220 go\r\n');
          s.removeAllListeners('data');
          const wrapped = new tls.TLSSocket(s, { isServer: true, key: m.key, cert: m.cert });
          wrapped.on('error', () => undefined);
          wrapped.on('data', onText(wrapped));
        } else s.write('500 unexpected\r\n');
      };
      socket.on('data', onText(socket));
    };
    const fake = await server({ raw });
    const config = testConfig(fake.port, { tlsMode: 'starttls', tlsCa: m.cert, auth: { user: 'u', password: secret('p') } });
    expect(await failure(mailer(config).send(testMessage()))).toMatchObject({ code: 'auth_failed', outcome: 'permanent', scope: 'server', stage: 'auth' });
    expect(helloes).toBe(2);
  });

  it('a server that speaks first over TLS after STARTTLS is out of turn', async () => {
    const m = material();
    const raw = (socket: net.Socket): void => {
      socket.write('220 fake.test\r\n');
      socket.on('data', (chunk: Buffer) => {
        const text = chunk.toString('latin1');
        if (/^EHLO/.test(text)) socket.write('250-fake\r\n250 STARTTLS\r\n');
        else if (text === 'STARTTLS\r\n') {
          socket.write('220 go\r\n');
          socket.removeAllListeners('data');
          const wrapped = new tls.TLSSocket(socket, { isServer: true, key: m.key, cert: m.cert });
          wrapped.on('error', () => undefined);
          wrapped.on('secure', () => wrapped.write('250-early\r\n250 AUTH PLAIN\r\n'));
        }
      });
    };
    const fake = await server({ raw });
    const error = await failure(mailer(testConfig(fake.port, { tlsMode: 'starttls', tlsCa: m.cert })).send(testMessage()));
    expect(error).toMatchObject({ outcome: 'temporary' });
  });

  it('refuses an untrusted certificate after STARTTLS and sends nothing more', async () => {
    const fake = await server({ startTls: material(), auth: { user: 'u', pass: 'p' } });
    const config = testConfig(fake.port, { tlsMode: 'starttls', auth: { user: 'u', password: secret('p') } });
    expect(await failure(mailer(config).send(testMessage()))).toMatchObject({ code: 'tls_failed', outcome: 'permanent', stage: 'connect' });
    expect(fake.authAttempts()).toBe(0);
    expect(fake.commands.some((c) => /^(MAIL|RCPT|DATA)/i.test(c))).toBe(false);
  });

  it('refuses a certificate for another name after STARTTLS', async () => {
    const m = makeTlsMaterial({ altNames: [{ dns: 'other.example.test' }] });
    const fake = await server({ startTls: m });
    const config = testConfig(fake.port, { tlsMode: 'starttls', tlsCa: m.cert });
    expect(await failure(mailer(config).send(testMessage()))).toMatchObject({ code: 'tls_failed', outcome: 'permanent' });
    expect(fake.messages).toHaveLength(0);
  });

  it('the plain-loopback mode never starts TLS even when the server offers it, and is the only mode that may send in clear', async () => {
    const fake = await server({ startTls: material() });
    await mailer(testConfig(fake.port)).send(testMessage());
    expect(fake.commands.some((c) => c === 'STARTTLS')).toBe(false);
    expect(fake.messages[0]?.secure).toBe(false);
  });
});

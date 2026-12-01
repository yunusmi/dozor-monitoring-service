import { X509Certificate } from 'node:crypto';
import { afterEach, describe, expect, it } from 'vitest';
import { testConfig, testMessage } from '../testing/config.ts';
import { startFakeSmtp, type FakeSmtp, type FakeSmtpOptions } from '../testing/fake-smtp.ts';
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

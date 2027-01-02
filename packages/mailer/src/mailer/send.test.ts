import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import http from 'node:http';
import net from 'node:net';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { inspect } from 'node:util';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { testConfig, testMessage } from '../testing/config.ts';
import { startFakeSmtp, type FakeSmtp, type FakeSmtpOptions } from '../testing/fake-smtp.ts';
import { decodeWords, parseMessage } from '../testing/mime.ts';
import { CORE_SUBJECTS } from '../testing/core-subjects.ts';
import { activeCounts, countsBackTo } from '../testing/resources.ts';
import { startScripted } from '../testing/scripted-smtp.ts';
import { makeTlsMaterial } from '../testing/tls-material.ts';
import type { MailerConfig } from './config.ts';
import { MailerError } from './errors.ts';
import { buildRaw } from './send.ts';
import { createMailer, secret, type Mailer, type Resolver, type SendOptions } from './index.ts';
import type { CheckedMessage } from './message.ts';

const servers: FakeSmtp[] = [];
const mailers: Mailer[] = [];

async function server(options: FakeSmtpOptions = {}): Promise<FakeSmtp> {
  const s = await startFakeSmtp(options);
  servers.push(s);
  return s;
}

function mailer(config: MailerConfig): Mailer {
  const m = createMailer(config);
  mailers.push(m);
  return m;
}

afterEach(async () => {
  await Promise.all(mailers.splice(0).map((m) => m.close()));
  await Promise.all(servers.splice(0).map((s) => s.close()));
});

async function failure(promise: Promise<unknown>): Promise<MailerError> {
  try {
    await promise;
  } catch (error) {
    if (error instanceof MailerError) return error;
    throw error;
  }
  throw new Error('expected the send to fail');
}

/** Everything a log line or a serialiser could make out of an error. */
function dump(error: unknown): string {
  return [JSON.stringify(error), String(error), error instanceof Error ? (error.stack ?? '') : '', inspect(error, { depth: 6, showHidden: true })].join('\n');
}

const EXPECTED_HEADERS = ['auto-submitted', 'date', 'from', 'message-id', 'mime-version', 'subject', 'to'];

function topHeaders(raw: string): string[] {
  return [...new Set(parseMessage(raw).headers.map((h) => h.name.toLowerCase()))].sort();
}

describe('a send to a plain loopback server', () => {
  it('delivers one message and the server sees exactly the expected envelope and headers', async () => {
    const fake = await server();
    const result = await mailer(testConfig(fake.port)).send(testMessage({ subject: 'Проверка «API» не пройдена 🔥' }));
    expect(result).toEqual({ status: 'sent', messageId: '<n-1@dozor.example.test>', kind: 'notification' });
    expect(fake.messages).toHaveLength(1);
    const raw = fake.messages[0]?.raw ?? '';
    const parsed = parseMessage(raw);
    expect(parsed.header('From')).toEqual(['dozor@dozor.example.test']);
    expect(parsed.header('To')).toEqual(['user@example.test']);
    expect(parsed.header('Message-ID')).toEqual(['<n-1@dozor.example.test>']);
    expect(parsed.header('Auto-Submitted')).toEqual(['auto-generated']);
    expect(decodeWords(parsed.header('Subject')[0] ?? '')).toBe('Проверка «API» не пройдена 🔥');
    expect(topHeaders(raw)).toEqual(EXPECTED_HEADERS.concat(['content-type']).sort());
    expect(parsed.body).toContain('The check failed.');
    expect(parsed.body).toContain('<p>The check failed.</p>');
    expect(fake.commands.filter((c) => /^(MAIL|RCPT)/i.test(c))).toEqual(['MAIL FROM:<dozor@dozor.example.test>', 'RCPT TO:<user@example.test>']);
    expect(fake.commands.filter((c) => /^(EHLO|HELO)/i.test(c))).toEqual(['EHLO mailer.dozor.example.test']);
  });

  it('sends text only when there is no html', async () => {
    const fake = await server();
    const { html, ...withoutHtml } = testMessage();
    void html;
    await mailer(testConfig(fake.port)).send(withoutHtml);
    const parsed = parseMessage(fake.messages[0]?.raw ?? '');
    expect(parsed.header('Content-Type')[0]).toMatch(/^text\/plain/);
    expect(parsed.body).toContain('The check failed.');
  });

  it('puts neither address, subject, body nor credentials into the result', async () => {
    const fake = await server({ auth: { user: 'leak-user', pass: 'leak-pass' } });
    const m = mailer(testConfig(fake.port, { auth: { user: 'leak-user', password: secret('leak-pass') } }));
    const result = await m.send(testMessage({ to: 'leak-rcpt@example.test', subject: 'leak-subject', text: 'leak-body' }));
    const text = JSON.stringify(result) + inspect(result, { depth: 5 });
    expect(text).not.toMatch(/leak-/);
  });

  it('reads no environment: the host stays, and an untrusted certificate is refused in both TLS modes whatever it says', async () => {
    const untrusted = makeTlsMaterial({ altNames: [{ ip: [127, 0, 0, 1] }] });
    const plain = await server();
    const implicit = await server({ implicitTls: untrusted });
    const upgraded = await server({ startTls: untrusted });
    vi.stubEnv('SMTP_URL', 'smtp://evil.invalid:25');
    vi.stubEnv('SMTP_HOST', 'evil.invalid');
    vi.stubEnv('NODE_TLS_REJECT_UNAUTHORIZED', '0');
    try {
      await mailer(testConfig(plain.port)).send(testMessage());
      for (const [port, tlsMode] of [
        [implicit.port, 'tls'],
        [upgraded.port, 'starttls'],
      ] as const) {
        const error = await failure(mailer(testConfig(port, { tlsMode })).send(testMessage()));
        expect(error).toMatchObject({ code: 'tls_failed', outcome: 'permanent', scope: 'server' });
      }
    } finally {
      vi.unstubAllEnvs();
    }
    expect(plain.messages).toHaveLength(1);
    expect(implicit.messages).toHaveLength(0);
    expect(upgraded.messages).toHaveLength(0);
  });
});

describe('subjects made by the rules of core', () => {
  it.each(CORE_SUBJECTS.map(([, subject], i) => [i, subject] as const))(
    'title %i is accepted, arrives unchanged and adds nothing to the header',
    async (_i, subject) => {
      const fake = await server();
      await mailer(testConfig(fake.port)).send(testMessage({ subject }));
      const raw = fake.messages[0]?.raw ?? '';
      const lines = raw.slice(0, raw.indexOf('\r\n\r\n')).split('\r\n');
      const at = lines.findIndex((line) => line.startsWith('Subject:'));
      if (subject === '') {
        expect(at).toBe(-1);
        return;
      }
      const own = [lines[at]?.slice('Subject: '.length) ?? ''];
      for (let i = at + 1; lines[i]?.startsWith(' ') === true; i++) own.push(lines[i]?.slice(1) ?? '');
      const words = own.map((line) => /^=\?UTF-8\?B\?([A-Za-z0-9+/]+={0,2})\?=$/.exec(line)?.[1]);
      // Either plain text that no reader takes for an encoded word, or every line is one word of ours and nothing else.
      const plain = own.length === 1 && own[0] === subject && !subject.includes('=?');
      const decoded = words.map((word) => (word === undefined ? '<bad>' : new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(Buffer.from(word, 'base64'))));
      expect(plain ? subject : decoded.join('')).toBe(subject);
      for (const line of lines.slice(at, at + own.length)) expect(line.length).toBeLessThanOrEqual(76);
      const known = EXPECTED_HEADERS.concat(['content-type']).sort();
      expect(topHeaders(raw)).toEqual(known);
      expect(parseMessage(raw).headers).toHaveLength(known.length);
    },
  );
});

describe('header injection through the message', () => {
  const nastySubjects = [
    'hello\r\nBcc: attacker@example.test',
    'hello\nBcc: attacker@example.test',
    'hello\rBcc: attacker@example.test',
    'hello\u0000Bcc: attacker@example.test',
    'hello\u2028Bcc: attacker@example.test',
    'hello\u0085Bcc: attacker@example.test',
    'hello\u202eevil',
    'hello\u2066evil',
    ' padded',
    'x'.repeat(201),
  ];
  it.each(nastySubjects.map((s, i) => [i, s] as const))('refuses subject %i and opens no connection', async (_i, subject) => {
    const fake = await server();
    const error = await failure(mailer(testConfig(fake.port)).send(testMessage({ subject })));
    expect(error).toMatchObject({ code: 'invalid_message', outcome: 'permanent', field: 'subject' });
    expect(fake.connections()).toBe(0);
    expect(dump(error)).not.toContain('Bcc');
  });

  const nastyRecipients = [
    'a@example.test\r\nBcc: attacker@example.test',
    'a@example.test\nBcc: attacker@example.test',
    'a@example.test,attacker@example.test',
    'a@example.test;attacker@example.test',
    'a@example.test attacker@example.test',
    'Name <a@example.test>',
    '"Name" <a@example.test>',
    '"a@evil.test"@example.test',
    'a(comment)@example.test',
    'group: a@example.test, attacker@example.test;',
    'a@example.test>\r\nRCPT TO:<attacker@example.test',
    'a@example.test>',
    '=?utf-8?q?a?=@example.test',
    'a@пример.тест',
    'a\u202e@example.test',
    'a\u0000@example.test',
    `${'a'.repeat(300)}@example.test`,
    '-oQ/tmp@example.test',
  ];
  it.each(nastyRecipients.map((s, i) => [i, s] as const))('refuses recipient %i and opens no connection', async (_i, to) => {
    const fake = await server();
    const error = await failure(mailer(testConfig(fake.port)).send(testMessage({ to })));
    expect(error).toMatchObject({ code: 'invalid_message', outcome: 'permanent', field: 'to' });
    expect(fake.connections()).toBe(0);
  });

  it.each(['<a@b>\r\nBcc: attacker@example.test', 'a@b.test', '<a b@c.test>', '<a@b.test> <c@d.test>', '<a@b.test>\n'])(
    'refuses message id %j',
    async (messageId) => {
      const fake = await server();
      const error = await failure(mailer(testConfig(fake.port)).send(testMessage({ messageId })));
      expect(error).toMatchObject({ code: 'invalid_message', field: 'messageId' });
      expect(fake.connections()).toBe(0);
    },
  );

  it('T-564: a follow-up carries exactly one In-Reply-To and one References header with the given ids, nothing more', async () => {
    const fake = await server();
    const down = '<dozor-incident-1-critical-ab@notify.dozor.example.test>';
    const warn = '<dozor-incident-1-warning-ab@notify.dozor.example.test>';
    await mailer(testConfig(fake.port)).send(testMessage({ inReplyTo: down, references: [warn, down] }));
    const raw = fake.messages[0]?.raw ?? '';
    const parsed = parseMessage(raw);
    expect(parsed.header('In-Reply-To')).toEqual([down]);
    expect(parsed.header('References')).toEqual([`${warn} ${down}`]);
    expect(parsed.header('Message-ID')).toEqual(['<n-1@dozor.example.test>']);
    expect(topHeaders(raw)).toEqual(EXPECTED_HEADERS.concat(['content-type', 'in-reply-to', 'references']).sort());
  });

  it.each([
    ['inReplyTo', { inReplyTo: '<a@b.test>\r\nBcc: attacker@example.test' }],
    ['inReplyTo', { inReplyTo: '<a@b.test> <c@d.test>' }],
    ['references', { references: ['<a@b.test>\r\nBcc: attacker@example.test'] }],
    ['references', { references: ['<a@b.test>', 'c@d.test\nBcc: attacker@example.test'] }],
    ['references', { references: '<a@b.test>\r\nBcc: attacker@example.test' }],
  ])('T-564: refuses a bad %s and opens no connection', async (field, overrides) => {
    const fake = await server();
    const error = await failure(mailer(testConfig(fake.port)).send(testMessage(overrides)));
    expect(error).toMatchObject({ code: 'invalid_message', outcome: 'permanent', field });
    expect(fake.connections()).toBe(0);
    expect(dump(error)).not.toContain('Bcc');
  });

  it('a clean subject that only looks suspicious arrives as one Subject header and no extra header', async () => {
    const fake = await server();
    const subject = 'Re: Bcc: attacker@example.test; To: x@example.test (not a header)';
    await mailer(testConfig(fake.port)).send(testMessage({ subject }));
    const raw = fake.messages[0]?.raw ?? '';
    const parsed = parseMessage(raw);
    expect(parsed.header('Subject').map(decodeWords)).toEqual([subject]);
    expect(parsed.header('Bcc')).toEqual([]);
    expect(parsed.header('To')).toEqual(['user@example.test']);
    expect(topHeaders(raw)).toEqual(EXPECTED_HEADERS.concat(['content-type']).sort());
  });

  it('a 200 character subject and a long non-ASCII subject are folded but stay one header with the same text', async () => {
    const fake = await server();
    const subject = 'Сбой сервиса '.repeat(12).trim() + '🔥'.repeat(20);
    await mailer(testConfig(fake.port)).send(testMessage({ subject }));
    const parsed = parseMessage(fake.messages[0]?.raw ?? '');
    expect(parsed.header('Subject')).toHaveLength(1);
    expect(decodeWords(parsed.header('Subject')[0] ?? '')).toBe(subject);
    for (const line of (fake.messages[0]?.raw ?? '').split('\r\n')) expect(line.length).toBeLessThanOrEqual(998);
  });

  it('a body that imitates SMTP and headers stays inside one message', async () => {
    const fake = await server();
    const text = ['Hello', '.', '', 'QUIT', '\r\n.\r\nMAIL FROM:<attacker@example.test>', 'Bcc: attacker@example.test', '', '..dotted', '.'].join('\r\n');
    await mailer(testConfig(fake.port)).send(testMessage({ text, html: '<p>.\r\n.\r\nDATA</p>' }));
    expect(fake.messages).toHaveLength(1);
    expect(fake.commands).toEqual([
      'EHLO mailer.dozor.example.test',
      'MAIL FROM:<dozor@dozor.example.test>',
      'RCPT TO:<user@example.test>',
      'DATA',
      'QUIT',
    ]);
    expect(topHeaders(fake.messages[0]?.raw ?? '')).toEqual(EXPECTED_HEADERS.concat(['content-type']).sort());
  });

  it('a body with a very long line is sent as a valid message (no line over 998 characters on the wire)', async () => {
    const fake = await server();
    await mailer(testConfig(fake.port)).send(testMessage({ text: 'long '.repeat(5000), html: `<p>${'x'.repeat(20_000)}</p>` }));
    expect(fake.messages).toHaveLength(1);
    for (const line of (fake.messages[0]?.raw ?? '').split('\r\n')) expect(line.length).toBeLessThanOrEqual(998);
  });
});

describe('files and URLs are never read from the message', () => {
  it('refuses a body given as { path } or { href } before any connection', async () => {
    const fake = await server();
    const m = mailer(testConfig(fake.port));
    for (const overrides of [{ text: { path: 'package.json' } }, { html: { path: 'package.json' } }, { text: { href: 'http://127.0.0.1:9/x' } }, { html: { href: 'http://127.0.0.1:9/x' } }]) {
      expect(await failure(m.send(testMessage(overrides)))).toMatchObject({ code: 'invalid_message' });
    }
    expect(fake.connections()).toBe(0);
  });

  it('ignores attachments, alternatives, headers, raw and envelope properties of the input', async () => {
    const dir = mkdtempSync(path.join(tmpdir(), 'dozor-mailer-'));
    const secretFile = path.join(dir, 'secret.txt');
    writeFileSync(secretFile, 'FILE-CONTENT-MARKER');
    try {
      const fake = await server();
      await mailer(testConfig(fake.port)).send(
        testMessage({
          attachments: [{ path: secretFile }, { href: 'http://127.0.0.1:9/x' }],
          alternatives: [{ contentType: 'text/x', path: secretFile }],
          icalEvent: { path: secretFile },
          headers: { Bcc: 'attacker@example.test' },
          raw: 'From: x@example.test\r\n\r\nraw',
          envelope: { from: 'attacker@example.test', to: 'attacker@example.test' },
          cc: 'attacker@example.test',
          bcc: 'attacker@example.test',
          replyTo: 'attacker@example.test',
          list: { unsubscribe: 'http://127.0.0.1:9/x' },
        }),
      );
      const raw = fake.messages[0]?.raw ?? '';
      expect(raw).not.toContain('FILE-CONTENT-MARKER');
      expect(raw).not.toContain('attacker');
      expect(raw).not.toMatch(/content-disposition/i);
      expect(topHeaders(raw)).toEqual(EXPECTED_HEADERS.concat(['content-type']).sort());
      expect(fake.commands.filter((c) => /^RCPT/i.test(c))).toEqual(['RCPT TO:<user@example.test>']);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('html that points at files and URLs is sent as text, nothing is fetched', async () => {
    let requests = 0;
    const web = http.createServer((_req, res) => {
      requests++;
      res.end('x');
    });
    await new Promise<void>((resolve) => web.listen(0, '127.0.0.1', resolve));
    const address = web.address();
    const port = typeof address === 'object' && address !== null ? address.port : 0;
    try {
      const fake = await server();
      const html = `<img src="http://127.0.0.1:${port}/a.png"><img src="file:///C:/Windows/win.ini"><img src="cid:x">`;
      await mailer(testConfig(fake.port)).send(testMessage({ html }));
      expect(requests).toBe(0);
      expect((fake.messages[0]?.raw ?? '').replaceAll('=\r\n', '')).toContain('file:///C:/Windows/win.ini');
      expect(fake.messages[0]?.raw).not.toMatch(/\[fonts\]/);
    } finally {
      await new Promise<void>((resolve) => web.close(() => resolve()));
    }
  });

  it('the library itself is told to refuse files and URLs (a forged message with a path or an href fails to build)', async () => {
    const dir = mkdtempSync(path.join(tmpdir(), 'dozor-mailer-'));
    const secretFile = path.join(dir, 'secret.txt');
    writeFileSync(secretFile, 'FILE-CONTENT-MARKER');
    let requests = 0;
    const web = http.createServer((_req, res) => {
      requests++;
      res.end('URL-CONTENT-MARKER');
    });
    await new Promise<void>((resolve) => web.listen(0, '127.0.0.1', resolve));
    const address = web.address();
    const port = typeof address === 'object' && address !== null ? address.port : 0;
    try {
      const config = testConfig(1);
      const forged = (text: unknown): CheckedMessage => {
        // Deliberately bypasses the checks of checkMessage to prove the library switches.
        const message: unknown = { to: 'user@example.test', subject: 's', text, html: undefined, messageId: '<a@b.test>', inReplyTo: undefined, references: [], kind: 'notification' };
        return message as CheckedMessage;
      };
      for (const text of [{ path: secretFile }, { href: `http://127.0.0.1:${port}/x` }]) {
        const error = await failure(buildRaw(config, forged(text)));
        expect(error).toMatchObject({ code: 'internal_error' });
        expect(dump(error)).not.toContain('MARKER');
      }
      expect(requests).toBe(0);
    } finally {
      await new Promise<void>((resolve) => web.close(() => resolve()));
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe('errors and outcomes', () => {
  const marked = testMessage({ to: 'leak-rcpt@example.test', subject: 'leak-subject', text: 'leak-body', html: '<p>leak-body</p>' });
  const echo = 'leak-rcpt@example.test leak-subject leak-body leak-pass';

  async function outcomeOf(options: FakeSmtpOptions, config: Partial<MailerConfig> = {}): Promise<MailerError> {
    const fake = await server(options);
    const error = await failure(mailer(testConfig(fake.port, config)).send(marked));
    expect(dump(error)).not.toMatch(/leak-/);
    expect(dump(error)).not.toContain('127.0.0.1');
    return error;
  }

  it('connection refused is temporary and nothing was sent', async () => {
    const fake = await startFakeSmtp();
    const port = fake.port;
    await fake.close();
    const error = await failure(mailer(testConfig(port)).send(marked));
    expect(error).toMatchObject({ code: 'connection_failed', outcome: 'temporary', stage: 'connect' });
    expect(dump(error)).not.toMatch(/leak-/);
  });

  it('a refused greeting is a temporary protocol error', async () => {
    expect(await outcomeOf({ greeting: `554 ${echo}` })).toMatchObject({ outcome: 'temporary', stage: 'connect' });
  });

  it.each([
    ['MAIL FROM 550', { mailFrom: `550 ${echo}` }, 'permanent', 550],
    ['MAIL FROM 451', { mailFrom: `451 ${echo}` }, 'temporary', 451],
    ['RCPT TO 550', { rcptTo: `550 5.1.1 ${echo}` }, 'permanent', 550],
    ['RCPT TO 553', { rcptTo: `553 ${echo}` }, 'permanent', 553],
    ['RCPT TO 450', { rcptTo: `450 ${echo}` }, 'temporary', 450],
    ['DATA 554', { data: `554 ${echo}` }, 'permanent', 554],
    ['DATA 451', { data: `451 ${echo}` }, 'temporary', 451],
  ] as const)('%s before the body is %s and nothing was transferred', async (_name, options, outcome, status) => {
    const error = await outcomeOf(options);
    expect(error).toMatchObject({ code: 'rejected', outcome, smtpStatus: status });
    expect(error.stage).not.toBe('data');
  });

  it.each([
    ['final 451', `451 ${echo}`, 'temporary', 451],
    ['final 452', `452 ${echo}`, 'temporary', 452],
    ['final 550', `550 ${echo}`, 'permanent', 550],
    ['final 554', `554 ${echo}`, 'permanent', 554],
  ] as const)('%s after the body is the answer of the server, not "unknown"', async (_name, final, outcome, status) => {
    const error = await outcomeOf({ final });
    expect(error).toMatchObject({ code: 'rejected', outcome, smtpStatus: status, stage: 'data' });
  });

  it('the connection lost after the body is unknown', async () => {
    const error = await outcomeOf({ final: 'close' });
    expect(error).toMatchObject({ outcome: 'unknown', stage: 'data', messageId: '<n-1@dozor.example.test>', kind: 'notification' });
  });

  it('a missing answer after the body is unknown and ends at the total deadline', async () => {
    const started = Date.now();
    const error = await outcomeOf({ final: 'silence' }, { timeouts: { totalTimeoutMs: 600, connectTimeoutMs: 300, greetingTimeoutMs: 300, idleTimeoutMs: 600, closeTimeoutMs: 100 } });
    expect(error).toMatchObject({ code: 'timeout', outcome: 'unknown', stage: 'data' });
    expect(Date.now() - started).toBeLessThan(10_000);
  });

  it('a garbage answer after the body is unknown', async () => {
    const error = await outcomeOf({ final: 'garbage without a status' });
    expect(error.outcome).toBe('unknown');
  });

  it('the connection dropped while the body is on the way is unknown', async () => {
    const error = await outcomeOf({ data: 'close' });
    // DATA was never answered with 354: nothing of the body was sent.
    expect(error.outcome).not.toBe('unknown');
    const fake = await server({
      raw: (socket) => {
        socket.write('220 fake.test\r\n');
        socket.on('data', (chunk: Buffer) => {
          const text = chunk.toString('latin1');
          if (/^EHLO/i.test(text)) socket.write('250 fake.test\r\n');
          else if (/MAIL FROM/i.test(text)) socket.write('250 ok\r\n');
          else if (/RCPT TO/i.test(text)) socket.write('250 ok\r\n');
          else if (/^DATA/i.test(text)) socket.write('354 go\r\n');
          else socket.destroy();
        });
      },
    });
    const dropped = await failure(mailer(testConfig(fake.port)).send(marked));
    expect(dropped).toMatchObject({ outcome: 'unknown', stage: 'data' });
  });

  it('too large for the server is permanent and refused before the body', async () => {
    const fake = await server({ advertisedSize: 100 });
    const error = await failure(mailer(testConfig(fake.port)).send(marked));
    expect(error).toMatchObject({ code: 'message_too_large', outcome: 'permanent' });
    expect(fake.messages).toHaveLength(0);
  });

  it('keeps no cause and writes nothing to the console or the standard streams, whatever the server says', async () => {
    const written: string[] = [];
    const sinks = [
      vi.spyOn(console, 'log').mockImplementation((...args: unknown[]) => void written.push(args.map(String).join(' '))),
      vi.spyOn(console, 'warn').mockImplementation((...args: unknown[]) => void written.push(args.map(String).join(' '))),
      vi.spyOn(console, 'error').mockImplementation((...args: unknown[]) => void written.push(args.map(String).join(' '))),
      vi.spyOn(console, 'debug').mockImplementation((...args: unknown[]) => void written.push(args.map(String).join(' '))),
      vi.spyOn(process.stdout, 'write').mockImplementation((chunk: unknown) => {
        written.push(String(chunk));
        return true;
      }),
      vi.spyOn(process.stderr, 'write').mockImplementation((chunk: unknown) => {
        written.push(String(chunk));
        return true;
      }),
    ];
    try {
      const auth = { auth: { user: 'leak-user', password: secret('leak-pass') } };
      const refusing = await server({ rcptTo: `550 ${echo}`, auth: { user: 'leak-user', pass: 'leak-pass' } });
      const error = await failure(mailer(testConfig(refusing.port, auth)).send(marked));
      expect(error.cause).toBeUndefined();
      const ok = await server({ auth: { user: 'leak-user', pass: 'leak-pass' } });
      await mailer(testConfig(ok.port, auth)).send(marked);
      const broken = await server({ final: 'close' });
      await failure(mailer(testConfig(broken.port)).send(marked));
    } finally {
      for (const sink of sinks) sink.mockRestore();
    }
    expect(written.join(' | ')).not.toMatch(/leak-/);
  });

  it('the error and the result keep the Message-ID for the retry decision, nothing else of the message', async () => {
    const error = await outcomeOf({ final: 'close' });
    expect(Object.keys(JSON.parse(JSON.stringify(error)) as object).sort()).toEqual(['code', 'kind', 'messageId', 'name', 'outcome', 'scope', 'stage']);
  });
});

describe('credentials', () => {
  it('authenticates when the server asks for it', async () => {
    const fake = await server({ auth: { user: 'mailer', pass: 'p@ss w0rd' } });
    await mailer(testConfig(fake.port, { auth: { user: 'mailer', password: secret('p@ss w0rd') } })).send(testMessage());
    expect(fake.messages).toHaveLength(1);
    expect(fake.authAttempts()).toBe(1);
  });

  it('wrong credentials are permanent, nothing is sent, and the password is nowhere in the error', async () => {
    const fake = await server({ auth: { user: 'leak-user', pass: 'right' } });
    const error = await failure(mailer(testConfig(fake.port, { auth: { user: 'leak-user', password: secret('leak-pass') } })).send(testMessage()));
    expect(error).toMatchObject({ code: 'auth_failed', outcome: 'permanent', stage: 'auth', smtpStatus: 535 });
    expect(fake.messages).toHaveLength(0);
    expect(dump(error)).not.toMatch(/leak-|bGVhay1wYXNz/);
  });

  it('refuses to send credentials to a server that does not offer AUTH', async () => {
    const fake = await server();
    const error = await failure(mailer(testConfig(fake.port, { auth: { user: 'leak-user', password: secret('leak-pass') } })).send(testMessage()));
    expect(error).toMatchObject({ code: 'auth_failed', outcome: 'permanent', stage: 'auth' });
    expect(fake.authAttempts()).toBe(0);
    expect(fake.messages).toHaveLength(0);
  });
});

describe('connections and lifecycle', () => {
  it('opens a fresh connection per message and closes it before send returns', async () => {
    const fake = await server();
    const m = mailer(testConfig(fake.port));
    await m.send(testMessage({ messageId: '<n-1@dozor.example.test>' }));
    expect(fake.open()).toBeLessThanOrEqual(1);
    await fake.idle();
    await m.send(testMessage({ messageId: '<n-2@dozor.example.test>' }));
    await fake.idle();
    expect(fake.connections()).toBe(2);
    expect(fake.messages).toHaveLength(2);
  });

  it('every client socket is closed (its close event has fired) when send returns, after success and after failure', async () => {
    const opened: net.Socket[] = [];
    const closeEvents = new Set<net.Socket>();
    const original = net.connect.bind(net);
    const spy = vi.spyOn(net, 'connect').mockImplementation((...args: Parameters<typeof net.connect>) => {
      const socket = original(...args);
      opened.push(socket);
      socket.once('close', () => closeEvents.add(socket));
      return socket;
    });
    try {
      const fake = await server();
      await mailer(testConfig(fake.port)).send(testMessage());
      expect(opened.filter((socket) => closeEvents.has(socket))).toEqual(opened);
      expect(opened).toHaveLength(1);
      const refusing = await server({ rcptTo: '550 no' });
      await failure(mailer(testConfig(refusing.port)).send(testMessage()));
      expect(opened.filter((socket) => closeEvents.has(socket))).toEqual(opened);
      expect(opened).toHaveLength(2);
      const silent = await server({ final: 'silence' });
      const tight = { totalTimeoutMs: 300, connectTimeoutMs: 200, greetingTimeoutMs: 200, idleTimeoutMs: 300, closeTimeoutMs: 100 };
      await failure(mailer(testConfig(silent.port, { timeouts: tight })).send(testMessage()));
      expect(opened.filter((socket) => closeEvents.has(socket))).toEqual(opened);
      expect(opened).toHaveLength(3);
    } finally {
      spy.mockRestore();
    }
  });

  it('leaves no socket and no timer behind, after success and after failures', async () => {
    const fake = await server();
    const before = activeCounts();
    const m = mailer(testConfig(fake.port));
    await m.send(testMessage());
    await fake.idle();
    await new Promise<void>((resolve) => setImmediate(resolve));
    expect((await countsBackTo(before)).sockets).toBeLessThanOrEqual(before.sockets);
    expect((await countsBackTo(before)).timers).toBeLessThanOrEqual(before.timers);
    const bad = await server({ rcptTo: '550 no' });
    const m2 = mailer(testConfig(bad.port));
    await failure(m2.send(testMessage()));
    await bad.idle();
    await new Promise<void>((resolve) => setImmediate(resolve));
    expect((await countsBackTo(before)).sockets).toBeLessThanOrEqual(before.sockets);
    expect((await countsBackTo(before)).timers).toBeLessThanOrEqual(before.timers);
  });

  it('a message goes out on the config of its own mailer, also after the input object was changed', async () => {
    const a = await server();
    const b = await server();
    const configA = { ...testConfig(a.port) };
    const ma = mailer(configA);
    const mb = mailer(testConfig(b.port, { from: 'other@dozor.example.test' }));
    (configA as { port: number }).port = b.port;
    await ma.send(testMessage({ messageId: '<a-1@dozor.example.test>' }));
    await mb.send(testMessage({ messageId: '<b-1@dozor.example.test>' }));
    expect(a.messages).toHaveLength(1);
    expect(b.messages).toHaveLength(1);
    expect(parseMessage(a.messages[0]?.raw ?? '').header('From')).toEqual(['dozor@dozor.example.test']);
    expect(parseMessage(b.messages[0]?.raw ?? '').header('From')).toEqual(['other@dozor.example.test']);
  });

  it('sends in parallel up to the limit and refuses the next one as busy (temporary, nothing sent)', async () => {
    const fake = await server({ final: 'silence' });
    const config = testConfig(fake.port, {
      limits: { maxConcurrentSends: 2, maxServerResponseBytes: 4096, maxBodyBytes: 100_000 },
      timeouts: { totalTimeoutMs: 800, connectTimeoutMs: 400, greetingTimeoutMs: 400, idleTimeoutMs: 800, closeTimeoutMs: 100 },
    });
    const m = mailer(config);
    // The failures are collected from the start, so that no rejection is left without a handler while the third send is awaited.
    const first = failure(m.send(testMessage({ messageId: '<p-1@dozor.example.test>' })));
    const second = failure(m.send(testMessage({ messageId: '<p-2@dozor.example.test>' })));
    const third = await failure(m.send(testMessage({ messageId: '<p-3@dozor.example.test>' })));
    expect(third).toMatchObject({ code: 'busy', outcome: 'temporary' });
    expect(await first).toMatchObject({ code: 'timeout' });
    expect(await second).toMatchObject({ code: 'timeout' });
    // The slots are free again.
    const ok = await server();
    await mailer(testConfig(ok.port)).send(testMessage());
  });

  it('a hundred parallel sends print no warning about listeners', async () => {
    const warnings: string[] = [];
    const listen = (warning: Error): void => void warnings.push(warning.name);
    process.on('warning', listen);
    try {
      const fake = await startScripted();
      const relaxed = { totalTimeoutMs: 60_000, connectTimeoutMs: 60_000, greetingTimeoutMs: 60_000, idleTimeoutMs: 60_000, closeTimeoutMs: 60_000 };
      const m = mailer(testConfig(fake.port, { timeouts: relaxed, limits: { maxConcurrentSends: 100, maxServerResponseBytes: 4096, maxBodyBytes: 100_000 } }));
      const sends = Array.from({ length: 100 }, (_, i) => m.send(testMessage({ messageId: `<l-${i}@dozor.example.test>` })));
      expect(await failure(m.send(testMessage()))).toMatchObject({ code: 'busy', scope: 'local' });
      await Promise.all(sends);
      expect(fake.accepted()).toBe(100);
      await fake.close();
    } finally {
      process.off('warning', listen);
    }
    expect(warnings).toEqual([]);
  }, 90_000);

  it('close() refuses new sends, aborts a running one and returns when its socket is gone', async () => {
    const fake = await server({ greeting: 'silence' });
    const m = mailer(testConfig(fake.port));
    const running = failure(m.send(testMessage()));
    await new Promise<void>((resolve) => setImmediate(resolve));
    await m.close();
    await fake.idle();
    expect(fake.open()).toBe(0);
    expect(await running).toMatchObject({ code: 'mailer_closed', outcome: 'temporary' });
    expect(await failure(m.send(testMessage()))).toMatchObject({ code: 'mailer_closed', outcome: 'temporary' });
  });

  it('an abort signal stops a send before it starts and while it runs', async () => {
    const fake = await server({ greeting: 'silence' });
    const m = mailer(testConfig(fake.port));
    const already = AbortSignal.abort();
    expect(await failure(m.send(testMessage(), { signal: already }))).toMatchObject({ code: 'aborted', outcome: 'temporary' });
    expect(fake.connections()).toBe(0);
    const controller = new AbortController();
    const running = failure(m.send(testMessage(), { signal: controller.signal }));
    await new Promise<void>((resolve) => setImmediate(resolve));
    const before = activeCounts();
    controller.abort();
    expect(await running).toMatchObject({ code: 'aborted', outcome: 'temporary', stage: 'connect' });
    await fake.idle();
    expect((await countsBackTo(before)).timers).toBeLessThanOrEqual(before.timers);
  });

  it('an abort after the body started is unknown', async () => {
    const fake = await server({ final: 'silence' });
    const m = mailer(testConfig(fake.port));
    const controller = new AbortController();
    const running = failure(m.send(testMessage(), { signal: controller.signal }));
    for (;;) {
      if (fake.messages.length > 0) break;
      await new Promise<void>((resolve) => setImmediate(resolve));
    }
    controller.abort();
    expect(await running).toMatchObject({ code: 'aborted', outcome: 'unknown', stage: 'data' });
  });
});

describe('the total deadline', () => {
  const tight = { totalTimeoutMs: 500, connectTimeoutMs: 400, greetingTimeoutMs: 400, idleTimeoutMs: 400, closeTimeoutMs: 100 };

  it('a server that never greets ends at the deadline', async () => {
    const fake = await server({ greeting: 'silence' });
    const started = Date.now();
    const error = await failure(mailer(testConfig(fake.port, { timeouts: tight })).send(testMessage()));
    expect(error).toMatchObject({ outcome: 'temporary', stage: 'connect' });
    expect(Date.now() - started).toBeLessThan(10_000);
    await fake.idle();
  });

  it('a name that never resolves ends at the deadline with no socket opened', async () => {
    const m = createMailer(
      testConfig(25, { host: 'mail.example.test', tlsMode: 'starttls', timeouts: tight }),
      { resolve: () => new Promise<string>(() => undefined) },
    );
    const started = Date.now();
    const before = activeCounts();
    const error = await failure(m.send(testMessage()));
    expect(error).toMatchObject({ code: 'timeout', outcome: 'temporary', stage: 'connect' });
    expect(Date.now() - started).toBeLessThan(10_000);
    expect((await countsBackTo(before)).sockets).toBeLessThanOrEqual(before.sockets);
    expect((await countsBackTo(before)).timers).toBeLessThanOrEqual(before.timers);
    await m.close();
  });

  it('a resolver that fails or answers nonsense is a temporary DNS error', async () => {
    for (const resolve of [() => Promise.reject(new Error('leak-host.example.test')), () => Promise.resolve('not an ip')]) {
      const m = createMailer(testConfig(25, { host: 'mail.example.test', tlsMode: 'starttls' }), { resolve });
      const error = await failure(m.send(testMessage()));
      expect(error).toMatchObject({ code: 'dns_failed', outcome: 'temporary', stage: 'connect' });
      expect(dump(error)).not.toContain('leak-host');
      await m.close();
    }
  });

  // Whatever the caller's own code does, the only rejection is a MailerError and nothing is left behind.
  const hostileResolvers: Array<[string, unknown]> = [
    ['throws at once', () => {
      throw new Error('leak-host.example.test');
    }],
    ['rejects with nothing', () => Promise.reject(new Error('leak-host'))],
    ['returns a plain address instead of a promise of a name', () => 'leak-host'],
    ['returns undefined', () => undefined],
    ['returns a number', () => Promise.resolve(2130706433)],
    ['returns a symbol', () => Promise.resolve(Symbol('leak-host'))],
    ['returns an object that claims to be an address', () => Promise.resolve({ toString: () => '127.0.0.1' })],
    ['returns a thenable that throws', () => ({ then: () => {
      throw new Error('leak-host');
    } })],
  ];
  it.each(hostileResolvers)('a resolver that %s gives a MailerError and leaves no timer and no listener', async (_name, resolve) => {
    const m = createMailer(testConfig(25, { host: 'mail.example.test', tlsMode: 'starttls' }), { resolve: resolve as Resolver });
    const listeners = vi.spyOn(AbortSignal.prototype, 'removeEventListener');
    const before = activeCounts();
    const error = await failure(m.send(testMessage()));
    expect(error).toMatchObject({ code: 'dns_failed', outcome: 'temporary', scope: 'server', stage: 'connect' });
    expect(dump(error)).not.toContain('leak-');
    expect((await countsBackTo(before)).timers).toBeLessThanOrEqual(before.timers);
    expect(listeners).toHaveBeenCalledWith('abort', expect.any(Function));
    listeners.mockRestore();
    await m.close();
  });

  it('a resolver may return an address without a promise', async () => {
    const m = makeTlsMaterial({ altNames: [{ dns: 'mail.example.test' }] });
    const fake = await server({ implicitTls: m });
    const resolve: unknown = () => '127.0.0.1';
    const sender = createMailer(testConfig(fake.port, { host: 'mail.example.test', tlsMode: 'tls', tlsCa: m.cert }), { resolve: resolve as Resolver });
    mailers.push(sender);
    expect((await sender.send(testMessage())).status).toBe('sent');
  });

  it('something that is not a resolver is refused when the mailer is made', () => {
    for (const resolve of ['x', 5, {}]) {
      expect(() => createMailer(testConfig(25), { resolve: resolve as unknown as Resolver })).toThrow(expect.objectContaining({ code: 'invalid_config', field: 'resolve' }));
    }
  });

  it('a wrong signal is refused before anything happens', async () => {
    const fake = await server();
    const m = mailer(testConfig(fake.port));
    const proxy: unknown = new Proxy({}, { getPrototypeOf: () => {
      throw new Error('leak-proxy');
    } });
    const throwing = { get signal(): AbortSignal {
      throw new Error('leak-getter');
    } };
    for (const options of [{ signal: 'x' }, { signal: {} }, { signal: null }, { signal: new AbortController() }, { signal: proxy }, throwing]) {
      const error = await failure(m.send(testMessage(), options as unknown as SendOptions));
      expect(error).toMatchObject({ code: 'invalid_message', field: 'signal', scope: 'local', stage: 'validate' });
      expect(dump(error)).not.toContain('leak-');
    }
    expect(fake.connections()).toBe(0);
  });

  it('a connection that cannot even be started is a MailerError and leaves nothing', async () => {
    const connect = vi.spyOn(net, 'connect').mockImplementation(() => {
      throw new Error('leak-connect');
    });
    const before = activeCounts();
    try {
      const error = await failure(mailer(testConfig(2525)).send(testMessage()));
      expect(error).toMatchObject({ code: 'connection_failed', outcome: 'temporary', stage: 'connect' });
      expect(dump(error)).not.toContain('leak-');
    } finally {
      connect.mockRestore();
    }
    expect((await countsBackTo(before)).timers).toBeLessThanOrEqual(before.timers);
  });

  it('the total time includes building the message', async () => {
    const fake = await server();
    const tiny = { totalTimeoutMs: 1, connectTimeoutMs: 1, greetingTimeoutMs: 1, idleTimeoutMs: 1, closeTimeoutMs: 1 };
    const error = await failure(mailer(testConfig(fake.port, { timeouts: tiny, limits: { maxConcurrentSends: 1, maxServerResponseBytes: 4096, maxBodyBytes: 1_000_000 } })).send(testMessage({ text: 'ж'.repeat(500_000), html: 'ж'.repeat(500_000) })));
    expect(error).toMatchObject({ code: 'timeout', outcome: 'temporary', stage: 'connect' });
    expect(fake.connections()).toBe(0);
  });

  it('a server that does not answer QUIT does not hold send beyond the close timeout; the result stays "sent"', async () => {
    const fake = await server({
      raw: (socket) => {
        socket.write('220 fake.test\r\n');
        // The end of the body may come in a chunk of its own: it is searched in all that was received.
        let received = '';
        socket.on('data', (chunk: Buffer) => {
          const text = chunk.toString('latin1');
          received += text;
          if (/^EHLO/i.test(text)) socket.write('250 fake.test\r\n');
          else if (/MAIL FROM/i.test(text) || /RCPT TO/i.test(text)) socket.write('250 ok\r\n');
          else if (/^DATA/i.test(text)) socket.write('354 go\r\n');
          else if (received.endsWith('\r\n.\r\n')) socket.write('250 queued\r\n');
          // QUIT is never answered and the socket stays open
        });
      },
    });
    const started = Date.now();
    const result = await mailer(testConfig(fake.port, { timeouts: { ...tight, closeTimeoutMs: 150 } })).send(testMessage());
    expect(result.status).toBe('sent');
    expect(Date.now() - started).toBeLessThan(10_000);
    await fake.idle();
  });
});

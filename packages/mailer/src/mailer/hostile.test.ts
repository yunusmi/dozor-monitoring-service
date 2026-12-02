import { randomBytes } from 'node:crypto';
import type net from 'node:net';
import { afterEach, describe, expect, it } from 'vitest';
import { testConfig, testMessage } from '../testing/config.ts';
import { startFakeSmtp, type FakeSmtp } from '../testing/fake-smtp.ts';
import { activeCounts, countsBackTo } from '../testing/resources.ts';
import type { MailerConfig } from './config.ts';
import { MailerError } from './errors.ts';
import { createMailer, type Mailer } from './index.ts';

const servers: FakeSmtp[] = [];
const mailers: Mailer[] = [];

afterEach(async () => {
  await Promise.all(mailers.splice(0).map((m) => m.close()));
  await Promise.all(servers.splice(0).map((s) => s.close()));
});

const TOTAL = 1500;
const RESPONSE_LIMIT = 4096;
// What a server can push into the socket buffers before the client has dropped it; an unbounded reader would take hundreds of MiB in 1.5 s.
const MAX_WRITTEN = 16 * 1024 * 1024;

function config(port: number): MailerConfig {
  return testConfig(port, {
    timeouts: { totalTimeoutMs: TOTAL, connectTimeoutMs: 1000, greetingTimeoutMs: 1000, idleTimeoutMs: 1000, closeTimeoutMs: 100 },
    limits: { maxConcurrentSends: 2, maxServerResponseBytes: RESPONSE_LIMIT, maxBodyBytes: 100_000 },
  });
}

interface Counter {
  written: number;
}

/** Writes `chunk` for as long as the peer reads, counting what went out; stops when the socket is gone. */
function flood(socket: net.Socket, chunk: string | Buffer, counter: Counter): void {
  const pump = (): void => {
    while (!socket.destroyed) {
      counter.written += chunk.length;
      if (!socket.write(chunk)) {
        socket.once('drain', pump);
        return;
      }
    }
  };
  pump();
}

/**
 * Plays the first steps of a normal server, then hands over. A pattern that ends with `$` is searched in all that was received,
 * since the end of the body may come in a chunk of its own; the others in the chunk.
 */
function speak(socket: net.Socket, steps: ReadonlyArray<[RegExp, (s: net.Socket) => void]>, greeting: (s: net.Socket) => void): void {
  greeting(socket);
  let received = '';
  socket.on('data', (chunk: Buffer) => {
    const text = chunk.toString('latin1');
    received += text;
    for (const [pattern, action] of steps) {
      if (pattern.source.endsWith('$') ? pattern.test(received) : pattern.test(text)) {
        action(socket);
        return;
      }
    }
  });
}

const ok = (line: string) => (s: net.Socket) => void s.write(`${line}\r\n`);

async function expectBounded(raw: (socket: net.Socket, counter: Counter) => void): Promise<{ error: MailerError; counter: Counter; elapsed: number; fake: FakeSmtp }> {
  const counter: Counter = { written: 0 };
  const fake = await startFakeSmtp({ raw: (socket) => raw(socket, counter) });
  servers.push(fake);
  const m = createMailer(config(fake.port));
  mailers.push(m);
  const before = activeCounts();
  const started = Date.now();
  let error: MailerError | undefined;
  try {
    await m.send(testMessage());
  } catch (caught) {
    if (caught instanceof MailerError) error = caught;
    else throw caught;
  }
  const elapsed = Date.now() - started;
  if (error === undefined) throw new Error('a hostile server must not make the send succeed');
  expect(elapsed).toBeLessThan(TOTAL + 5000);
  await fake.idle();
  // The handle of a closed socket leaves the list one turn after its close event.
  await new Promise<void>((resolve) => setImmediate(resolve));
  expect(fake.open()).toBe(0);
  expect((await countsBackTo(before)).timers).toBeLessThanOrEqual(before.timers);
  expect((await countsBackTo(before)).sockets).toBeLessThanOrEqual(before.sockets);
  return { error, counter, elapsed, fake };
}

describe('a hostile server cannot hang, crash or exhaust memory', () => {
  it('endless greeting without a line end: the client stops reading at its limit', async () => {
    const { error, counter } = await expectBounded((socket, counter) => flood(socket, 'A'.repeat(1024), counter));
    expect(error).toMatchObject({ code: 'protocol_error', outcome: 'temporary' });
    expect(counter.written).toBeLessThan(MAX_WRITTEN);
  });

  it('endless multi-line greeting: stops at the limit', async () => {
    const { error, counter } = await expectBounded((socket, counter) => flood(socket, '220-more and more text\r\n'.repeat(40), counter));
    expect(error).toMatchObject({ code: 'protocol_error', outcome: 'temporary' });
    expect(counter.written).toBeLessThan(MAX_WRITTEN);
  });

  it('endless multi-line answer to EHLO: stops at the limit', async () => {
    const { error, counter } = await expectBounded((socket, counter) =>
      speak(socket, [[/^EHLO/i, (s) => flood(s, '250-SIZE 1\r\n'.repeat(80), counter)]], ok('220 fake.test')),
    );
    expect(error).toMatchObject({ code: 'protocol_error', outcome: 'temporary' });
    expect(counter.written).toBeLessThan(MAX_WRITTEN);
  });

  it('an answer just over the configured limit is refused at once, the default of the library would wait for the deadline', async () => {
    const { error } = await expectBounded((socket) =>
      speak(socket, [[/^EHLO/i, (s) => void s.write('x'.repeat(RESPONSE_LIMIT * 2))]], ok('220 fake.test')),
    );
    expect(error).toMatchObject({ code: 'protocol_error', outcome: 'temporary' });
  });

  it('a huge single line: stops at the limit', async () => {
    const { error, counter } = await expectBounded((socket, counter) =>
      speak(socket, [[/^EHLO/i, (s) => flood(s, Buffer.alloc(64 * 1024, 0x78), counter)]], ok('220 fake.test')),
    );
    expect(error).toMatchObject({ code: 'protocol_error', outcome: 'temporary' });
    expect(counter.written).toBeLessThan(MAX_WRITTEN);
  });

  it('a slow drip of a greeting, one byte at a time, ends at the deadline', async () => {
    let timer: NodeJS.Timeout | undefined;
    const { error, elapsed } = await expectBounded((socket) => {
      let i = 0;
      timer = setInterval(() => {
        if (socket.destroyed) {
          clearInterval(timer);
          return;
        }
        socket.write('2');
        i++;
        if (i > 100_000) clearInterval(timer);
      }, 5);
      socket.on('close', () => clearInterval(timer));
    });
    clearInterval(timer);
    expect(error).toMatchObject({ outcome: 'temporary', stage: 'connect' });
    expect(elapsed).toBeLessThan(TOTAL + 5000);
  });

  it('a slow drip of a complete line (a byte every 30 ms) ends at the deadline, not after the whole line', async () => {
    let timer: NodeJS.Timeout | undefined;
    const line = `250 ${'x'.repeat(2000)}\r\n`;
    const { error } = await expectBounded((socket) => {
      speak(
        socket,
        [
          [
            /^EHLO/i,
            (s) => {
              let i = 0;
              timer = setInterval(() => {
                if (s.destroyed || i >= line.length) {
                  clearInterval(timer);
                  return;
                }
                s.write(line.charAt(i++));
              }, 30);
            },
          ],
        ],
        ok('220 fake.test'),
      );
    });
    clearInterval(timer);
    expect(error.outcome).toBe('temporary');
  });

  it.each([
    ['at once', (s: net.Socket) => s.destroy()],
    ['after half a greeting', (s: net.Socket) => s.end('220 fa')],
    ['right after the greeting', (s: net.Socket) => s.end('220 fake.test\r\n')],
  ] as const)('a server that closes %s', async (_name, action) => {
    const { error } = await expectBounded((socket) => action(socket));
    expect(error.outcome).toBe('temporary');
    expect(error.code).not.toBe('internal_error');
  });

  it('a server that closes after EHLO and after MAIL FROM', async () => {
    const afterEhlo = await expectBounded((socket) => speak(socket, [[/^EHLO/i, (s) => s.destroy()]], ok('220 fake.test')));
    expect(afterEhlo.error.outcome).toBe('temporary');
    const afterMail = await expectBounded((socket) =>
      speak(socket, [[/^EHLO/i, ok('250 fake.test')], [/^MAIL/i, (s) => s.destroy()]], ok('220 fake.test')),
    );
    expect(afterMail.error.outcome).toBe('temporary');
  });

  it('random bytes as a greeting and as an answer', async () => {
    const asGreeting = await expectBounded((socket) => {
      socket.write(randomBytes(50_000));
    });
    expect(asGreeting.error.outcome).toBe('temporary');
    const asAnswer = await expectBounded((socket) => speak(socket, [[/^EHLO/i, (s) => s.write(randomBytes(3000))]], ok('220 fake.test')));
    expect(asAnswer.error.outcome).toBe('temporary');
  });

  it('answers with NUL bytes, bare CR and a status that is not a number', async () => {
    for (const greeting of ['\u0000\u0000\u0000\r\n', '220\r', '2x0 hello\r\n', '999 no\r\n', '\r\n\r\n\r\n', '220-\r\n220-\r\n']) {
      const { error } = await expectBounded((socket) => {
        socket.write(greeting);
      });
      expect(error.outcome).toBe('temporary');
    }
  });

  it('answers to the body that never end are "unknown" and end at the deadline', async () => {
    const { error, counter } = await expectBounded((socket, counter) =>
      speak(
        socket,
        [
          [/^EHLO/i, ok('250 fake.test')],
          [/^(MAIL|RCPT)/i, ok('250 ok')],
          [/^DATA/i, ok('354 go')],
          [/\r\n\.\r\n$/, (s) => flood(s, '250-queued but not really\r\n'.repeat(100), counter)],
        ],
        ok('220 fake.test'),
      ),
    );
    expect(error).toMatchObject({ code: 'protocol_error', outcome: 'unknown', stage: 'data' });
    // The flood really started: the end of the body was seen.
    expect(counter.written).toBeGreaterThan(0);
    expect(counter.written).toBeLessThan(MAX_WRITTEN);
  });

  it('a body that the server never reads (the socket buffer fills up) ends at the deadline as unknown', async () => {
    const fake = await startFakeSmtp({
      raw: (socket) =>
        speak(
          socket,
          [
            [/^EHLO/i, ok('250 fake.test')],
            [/^(MAIL|RCPT)/i, ok('250 ok')],
            [
              /^DATA/i,
              (s) => {
                s.write('354 go\r\n');
                s.pause();
              },
            ],
          ],
          ok('220 fake.test'),
        ),
    });
    servers.push(fake);
    const m = createMailer(config(fake.port));
    mailers.push(m);
    const started = Date.now();
    const error = await m.send(testMessage({ text: 'x '.repeat(40_000), html: `<p>${'y'.repeat(90_000)}</p>` })).then(
      () => undefined,
      (caught: unknown) => caught,
    );
    expect(error).toBeInstanceOf(MailerError);
    expect(error).toMatchObject({ outcome: 'unknown', stage: 'data' });
    expect(Date.now() - started).toBeLessThan(TOTAL + 5000);
  });

  it('a server that accepts connections and never speaks does not hold many parallel sends beyond the deadline', async () => {
    const fake = await startFakeSmtp({ greeting: 'silence' });
    servers.push(fake);
    const m = createMailer(config(fake.port));
    mailers.push(m);
    const started = Date.now();
    const results = await Promise.allSettled([m.send(testMessage({ messageId: '<h-1@dozor.example.test>' })), m.send(testMessage({ messageId: '<h-2@dozor.example.test>' }))]);
    expect(results.every((r) => r.status === 'rejected')).toBe(true);
    expect(Date.now() - started).toBeLessThan(TOTAL + 5000);
    await fake.idle();
    expect(fake.open()).toBe(0);
  });
});

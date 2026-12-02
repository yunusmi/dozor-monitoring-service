// A server, or anybody on the way to it, that sends as much as it can: the work is bounded by the byte limit of the dialogue.
import net from 'node:net';
import tls from 'node:tls';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { testConfig, testMessage } from '../testing/config.ts';
import { activeCounts } from '../testing/resources.ts';
import { startScripted, turns, type ScriptOptions, type Scripted } from '../testing/scripted-smtp.ts';
import { makeTlsMaterial } from '../testing/tls-material.ts';
import type { MailerConfig } from './config.ts';
import { MailerError } from './errors.ts';
import { createMailer, MAX_SERVER_BYTES, type Mailer } from './index.ts';
import { ReplyParser } from './wire.ts';

const servers: Scripted[] = [];
const mailers: Mailer[] = [];

afterEach(async () => {
  vi.restoreAllMocks();
  await Promise.all(mailers.splice(0).map((m) => m.close()));
  await Promise.all(servers.splice(0).map((s) => s.close()));
});

const TOTAL = 4000;
const timeouts = { totalTimeoutMs: TOTAL, connectTimeoutMs: TOTAL, greetingTimeoutMs: TOTAL, idleTimeoutMs: TOTAL, closeTimeoutMs: TOTAL };
const limits = (maxServerResponseBytes: number): Partial<MailerConfig> => ({
  timeouts,
  limits: { maxConcurrentSends: 2, maxServerResponseBytes, maxBodyBytes: 100_000 },
});
const material = makeTlsMaterial({ altNames: [{ ip: [127, 0, 0, 1] }] });

interface Run {
  readonly error: MailerError;
  /** Turns of work somebody scheduled during the send (the library took one per line of the server). */
  readonly scheduled: number;
  /** What the client took out of its TCP sockets. */
  readonly taken: number;
}

async function attack(options: ScriptOptions, config: Partial<MailerConfig>): Promise<Run> {
  const server = await startScripted(options);
  servers.push(server);
  const mailer = createMailer(testConfig(server.port, config));
  mailers.push(mailer);
  const sockets: net.Socket[] = [];
  const connect = net.connect.bind(net);
  vi.spyOn(net, 'connect').mockImplementation((...args: Parameters<typeof net.connect>) => {
    const socket = connect(...args);
    sockets.push(socket);
    return socket;
  });
  const immediate = vi.spyOn(globalThis, 'setImmediate');
  const error = await mailer.send(testMessage()).then(
    () => undefined,
    (caught: unknown) => caught,
  );
  const scheduled = immediate.mock.calls.length;
  const taken = sockets.reduce((sum, s) => sum + s.bytesRead, 0);
  expect(sockets.every((s) => s.destroyed)).toBe(true);
  await mailer.close();
  vi.restoreAllMocks();
  // Node itself frees a TLS socket on the next turn; a chain of work that goes on would still be there after some turns.
  await turns(5);
  expect(activeCounts().immediates).toBe(0);
  if (!(error instanceof MailerError)) throw new Error('a flood must not make the send succeed');
  return { error, scheduled, taken };
}

const SIZE = 2 * 1024 * 1024;
const LINES = [
  ['LF', '\n'],
  ['CRLF', '\r\n'],
  ['blank space', ' \r\n'],
  ['complete replies', '250 ok\r\n'],
  ['continued replies', '250-ok\r\n'],
  ['no line end', 'x'],
] as const;

type Place = readonly [string, (bytes: string) => ScriptOptions, Partial<MailerConfig>, string];

const PLACES: readonly Place[] = [
  ['instead of the greeting', (bytes) => ({ answers: { greeting: bytes } }), {}, 'temporary'],
  ['instead of the answer to EHLO', (bytes) => ({ answers: { ehlo: bytes } }), {}, 'temporary'],
  ['after a greeting in the same write', (bytes) => ({ answers: { greeting: `220 x\r\n${bytes}` } }), {}, 'temporary'],
  ['after DATA', (bytes) => ({ answers: { data: `354 x\r\n${bytes}` } }), {}, 'temporary'],
  ['after the body', (bytes) => ({ answers: { final: bytes } }), {}, 'unknown'],
  ['after the result', (bytes) => ({ answers: { final: `250 x\r\n${bytes}` } }), {}, 'unknown'],
  ['in plain text before STARTTLS', (bytes) => ({ answers: { ehlo: bytes } }), { tlsMode: 'starttls', tlsCa: material.cert }, 'temporary'],
  ['in plain text after the answer to STARTTLS', (bytes) => ({ extensions: ['STARTTLS'], answers: { starttls: `220 x\r\n${bytes}` } }), { tlsMode: 'starttls', tlsCa: material.cert }, 'temporary'],
  ['over TLS after STARTTLS', (bytes) => ({ extensions: ['STARTTLS'], startTls: material, answers: { mail: bytes } }), { tlsMode: 'starttls', tlsCa: material.cert }, 'temporary'],
  ['over TLS instead of the greeting', (bytes) => ({ implicitTls: material, answers: { greeting: bytes } }), { tlsMode: 'tls', tlsCa: material.cert }, 'temporary'],
  ['over TLS after the body', (bytes) => ({ implicitTls: material, answers: { final: bytes } }), { tlsMode: 'tls', tlsCa: material.cert }, 'unknown'],
];

describe.each(PLACES)('a flood %s', (_place, script, config, outcome) => {
  it.each(LINES)(
    'of %s ends at the limit, and nothing runs after it',
    async (_name, line) => {
      const { error, scheduled, taken } = await attack(script(line.repeat(SIZE / line.length)), { ...limits(MAX_SERVER_BYTES), ...config });
      expect(error).toMatchObject({ code: 'protocol_error', outcome });
      // Work, not time: 2 MiB would be a third of a million lines and more. The margin is for what the fake server schedules.
      expect(scheduled).toBeLessThan(200);
      expect(taken).toBeLessThan(MAX_SERVER_BYTES * 8);
    },
    60_000,
  );
});

describe('the byte limit', () => {
  // The answers of the fake server up to the result, QUIT excluded: the limit counts the whole dialogue, not one answer.
  const spoken = (greeting: string): number =>
    [greeting, '250-fake.test\r\n250 HELP\r\n', '250 2.1.0 ok\r\n', '250 2.1.5 ok\r\n', '354 go on\r\n', '250 2.0.0 queued\r\n', '221 bye\r\n'].join('').length;

  it('counts all the answers together: exactly at the limit passes, one byte more does not', async () => {
    const limit = 1024;
    const empty = spoken('220 \r\n');
    const at = `220 ${'g'.repeat(limit - empty)}\r\n`;
    const send = async (greeting: string): Promise<unknown> => {
      const server = await startScripted({ answers: { greeting } });
      servers.push(server);
      const mailer = createMailer(testConfig(server.port, limits(limit)));
      mailers.push(mailer);
      return mailer.send(testMessage()).then(
        (r) => r.status,
        (error: unknown) => error,
      );
    };
    expect(spoken(at)).toBe(limit);
    expect(await send(at)).toBe('sent');
    expect(await send(`220 ${'g'.repeat(limit - empty + 1)}\r\n`)).toMatchObject({ code: 'protocol_error', outcome: 'unknown' });
  });

  it('cannot be raised above 64 KiB', () => {
    expect(MAX_SERVER_BYTES).toBe(65_536);
    expect(() => createMailer(testConfig(25, limits(65_537)))).toThrow(MailerError);
    expect(() => createMailer(testConfig(25, limits(65_536)))).not.toThrow();
  });

  it('a server that puts every byte into a TLS record of its own ends long before the text limit', async () => {
    // Each write is a record. The dialogue would take all 60000 bytes (and as many events) and then wait for the deadline.
    let written = 0;
    const server = tls.createServer({ key: material.key, cert: material.cert, minVersion: 'TLSv1.3' }, (socket) => {
      socket.on('error', () => undefined);
      const pump = (): void => {
        // Only after the last one is out, otherwise Node would join them into one record.
        if (socket.destroyed || written >= 60_000) return;
        written++;
        socket.write('x', pump);
      };
      pump();
    });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    const address = server.address();
    const port = typeof address === 'object' && address !== null ? address.port : 0;
    try {
      const config = { ...limits(MAX_SERVER_BYTES), tlsMode: 'tls' as const, tlsCa: material.cert, timeouts: { ...timeouts, totalTimeoutMs: 30_000, greetingTimeoutMs: 30_000 } };
      const mailer = createMailer(testConfig(port, config));
      mailers.push(mailer);
      const error = await mailer.send(testMessage()).then(
        () => undefined,
        (caught: unknown) => caught,
      );
      expect(error).toMatchObject({ code: 'protocol_error', outcome: 'temporary', stage: 'connect' });
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  }, 40_000);
});

describe('ReplyParser', () => {
  const parse = (bytes: string, size: number): unknown => {
    const parser = new ReplyParser();
    let last: unknown = 'partial';
    for (let from = 0; from < bytes.length; from += size) {
      last = parser.push(Buffer.from(bytes.slice(from, from + size), 'latin1'));
      if (last !== 'partial' && from + size < bytes.length) return 'early';
    }
    return last;
  };

  it.each([
    ['250 ok\r\n', { status: 250, lines: ['ok'] }],
    ['250 ok\n', { status: 250, lines: ['ok'] }],
    ['250\r\n', { status: 250, lines: [''] }],
    ['250-a\r\n250-b\n250 c\r\n', { status: 250, lines: ['a', 'b', 'c'] }],
    ['599 last\r\n', { status: 599, lines: ['last'] }],
    ['200 first\r\n', { status: 200, lines: ['first'] }],
    ['250 ÿ\u0080\r\n', { status: 250, lines: ['ÿ\u0080'] }],
    ['250 ok', 'partial'],
    ['250-ok\r\n', 'partial'],
  ])('reads %j the same in one piece and cut at every size', (bytes, expected) => {
    for (let size = 1; size <= bytes.length; size++) expect([size, parse(bytes, size)]).toEqual([size, expected]);
  });

  it.each(['\n', '\r\n', ' \r\n', '199 x\r\n', '600 x\r\n', '25 x\r\n', '2500 x\r\n', '250x\r\n', '250-a\r\n251 b\r\n', '250 a\r\r\n', '250 a\rb\r\n', '250 a\u0000\r\n', '+250 a\r\n', ' 250 a\r\n'])(
    'refuses %j',
    (bytes) => {
      for (let size = 1; size <= bytes.length; size++) expect([size, parse(bytes, size)]).toEqual([size, 'invalid']);
    },
  );

  it.each(['250 ok\r\nx', '250 ok\r\n\r\n', '250 ok\r\n250 ok\r\n', '250 ok\n\n'])('refuses what follows the reply in one piece: %j', (bytes) => {
    expect(parse(bytes, bytes.length)).toBe('invalid');
  });

  it('the work per byte does not grow with the line: 64 KiB one byte at a time', () => {
    const parser = new ReplyParser();
    const byte = Buffer.from('2');
    const slice = vi.spyOn(String.prototype, 'slice');
    for (let i = 0; i < MAX_SERVER_BYTES; i++) parser.push(byte);
    const touched = slice.mock.results.reduce((sum, r) => sum + (typeof r.value === 'string' ? r.value.length : 0), 0);
    slice.mockRestore();
    expect(touched).toBe(MAX_SERVER_BYTES);
  });
});

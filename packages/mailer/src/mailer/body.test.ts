// The body and the answer to it: the last bytes, the final dot, and an answer that comes while the client is busy.
import { afterEach, describe, expect, it } from 'vitest';
import { testConfig, testMessage } from '../testing/config.ts';
import { startFakeSmtp } from '../testing/fake-smtp.ts';
import { startScripted } from '../testing/scripted-smtp.ts';
import { startThreaded, type ThreadedMode } from '../testing/threaded-smtp.ts';
import { makeTlsMaterial } from '../testing/tls-material.ts';
import { validateConfig, type MailerConfig } from './config.ts';
import { createMailer, MAX_BODY_BYTES } from './index.ts';
import { checkMessage } from './message.ts';
import { buildRaw, sendOnce } from './send.ts';
import { deliver, encodeBody } from './smtp.ts';
import { DialogueError, Wire } from './wire.ts';

const material = makeTlsMaterial({ altNames: [{ ip: [127, 0, 0, 1] }] });
const timeouts = { totalTimeoutMs: 60_000, connectTimeoutMs: 60_000, greetingTimeoutMs: 60_000, idleTimeoutMs: 60_000, closeTimeoutMs: 60_000 };
const limits = { maxConcurrentSends: 1, maxServerResponseBytes: 4096, maxBodyBytes: 1_000_000 };

const closers: Array<() => unknown> = [];
afterEach(async () => {
  for (const close of closers.splice(0)) await close();
});

function configFor(mode: ThreadedMode, port: number): MailerConfig {
  const tlsMode = mode === 'plain' ? 'plain-loopback' : mode;
  return testConfig(port, { tlsMode, timeouts, limits, ...(mode === 'plain' ? {} : { tlsCa: material.cert }) });
}

describe('a server in another thread that answers at once, a client whose loop is busy', () => {
  it.each([
    ['tls', 90_000],
    ['tls', 400_000],
    ['starttls', 90_000],
    ['plain', 90_000],
    ['tls', 60_000],
    ['tls', 2000],
  ] as const)(
    '%s, a body of %i bytes: every accepted mail is reported as sent',
    async (mode, size) => {
      const server = await startThreaded(mode, material);
      const mailer = createMailer(configFor(mode, server.port));
      const busy = setInterval(() => {
        const until = performance.now() + 5;
        while (performance.now() < until);
      }, 1);
      closers.push(() => clearInterval(busy), () => mailer.close(), server.close);
      const results: string[] = [];
      for (let i = 0; i < 10; i++) {
        const sent = mailer.send(testMessage({ text: 'y'.repeat(size), html: undefined, messageId: `<r-${i}@dozor.example.test>` }));
        results.push(await sent.then((r) => r.status, String));
      }
      expect(results).toEqual(Array<string>(10).fill('sent'));
      expect(await server.accepted()).toBe(10);
    },
    60_000,
  );
});

describe('an answer before the final dot is still out of turn', () => {
  it.each(['plain', 'tls'] as const)('%s: whatever it says, the result is unknown', async (mode) => {
    for (const answer of ['250 queued\r\n', '451 no\r\n', '550 no\r\n', '354 again\r\n', 'x']) {
      let told = false;
      const server = await startFakeSmtp({
        ...(mode === 'tls' ? { implicitTls: material } : {}),
        raw: (socket) => {
          socket.write('220 fake.test\r\n');
          socket.on('data', (chunk: Buffer) => {
            const text = chunk.toString('latin1');
            if (/^EHLO|^MAIL|^RCPT/.test(text)) socket.write('250 ok\r\n');
            else if (text === 'DATA\r\n') socket.write('354 go\r\n');
            else if (!told) {
              told = true;
              socket.pause();
              socket.write(answer);
            }
          });
        },
      });
      closers.push(server.close);
      // Far more than the socket buffers take: the final dot cannot leave while the server does not read. Larger than a mailer sends.
      const raw = Buffer.from(`${'y'.repeat(998)}\r\n`.repeat(24_000));
      const error: unknown = await sendOnce(
        {
          config: validateConfig({ ...configFor(mode, server.port), timeouts: { ...timeouts, closeTimeoutMs: 500 } }),
          resolve: () => Promise.reject(new Error('not used')),
          signal: new AbortController().signal,
          until: performance.now() + 60_000,
          abortCode: () => 'aborted',
        },
        checkMessage(testMessage(), 1000),
        raw,
      ).catch((caught: unknown) => caught);
      expect(error).toMatchObject({ outcome: 'unknown', code: 'protocol_error', stage: 'data', smtpStatus: undefined });
    }
  }, 60_000);
});

describe('the end of the body', () => {
  const message = checkMessage(testMessage(), 1000);
  const env = (port: number): Parameters<typeof sendOnce>[0] => ({
    config: validateConfig(testConfig(port)),
    resolve: () => Promise.reject(new Error('not used')),
    signal: new AbortController().signal,
    until: performance.now() + 10_000,
    abortCode: () => 'aborted',
  });

  /** What the server got between DATA and the final dot, dots undone, and nothing of it was read as a command. */
  async function arrives(raw: string): Promise<string> {
    const server = await startScripted();
    closers.push(server.close);
    await sendOnce(env(server.port), message, Buffer.from(raw, 'latin1'));
    expect(server.commands.map((c) => c.split(/[ :]/)[0])).toEqual(['EHLO', 'MAIL', 'RCPT', 'DATA', 'QUIT']);
    expect(server.bodies).toHaveLength(1);
    const lines = `${server.bodies[0] ?? ''}\r\n`.split('\r\n');
    return lines.map((line) => (line.startsWith('.') ? line.slice(1) : line)).join('\r\n');
  }

  it.each([
    ['', '\r\n'],
    ['a', 'a\r\n'],
    ['a\r', 'a\r\n'],
    ['a\n', 'a\r\n'],
    ['a\r\n', 'a\r\n'],
    ['.', '.\r\n'],
    ['..', '..\r\n'],
    ['a\r\n.', 'a\r\n.\r\n'],
    ['a\r\n.\r', 'a\r\n.\r\n'],
    ['a\r\n.\n', 'a\r\n.\r\n'],
    ['a\r\n.\r\n', 'a\r\n.\r\n'],
    ['a\r\n.\r\nQUIT\r\n', 'a\r\n.\r\nQUIT\r\n'],
    ['\n.\r.\r\n.\n', '\r\n.\r\n.\r\n.\r\n'],
    ['\r\n\r\n', '\r\n\r\n'],
  ])('%j arrives as %j', async (raw, expected) => {
    expect(await arrives(raw)).toBe(expected);
  });

  it('a dot line at every offset around the boundary between two writes', async () => {
    for (let pad = 65_528; pad <= 65_540; pad++) {
      const raw = `${'a'.repeat(pad)}\r\n.\r\n.b\r\n.`;
      expect([pad, (await arrives(raw)) === `${raw}\r\n`]).toEqual([pad, true]);
    }
  });

  it('text that is not 7 bit is refused for good, and nothing is even connected', async () => {
    for (const bad of ['\u0000', '\u0080', 'ÿ']) {
      const server = await startScripted();
      closers.push(server.close);
      const error: unknown = await sendOnce(env(server.port), message, Buffer.from(`a${bad}`, 'latin1')).catch((caught: unknown) => caught);
      expect(error).toMatchObject({ code: 'internal_error', outcome: 'permanent', scope: 'local' });
      expect(server.commands).toEqual([]);
      const wire = new Wire(1024);
      const progress = { stage: 'connect' as const, bodyStarted: false };
      const direct: unknown = await deliver(wire, env(1).config, message, Buffer.from(bad, 'latin1'), () => Promise.resolve(''), progress).catch((e: unknown) => e);
      expect(direct).toBeInstanceOf(DialogueError);
    }
  });
});

describe('the work on one body', () => {
  it('is bounded by the ceiling of maxBodyBytes: exactly there passes, one byte more is refused', () => {
    expect(MAX_BODY_BYTES).toBe(1_000_000);
    const config = testConfig(25);
    expect(() => validateConfig({ ...config, limits: { ...config.limits, maxBodyBytes: MAX_BODY_BYTES } })).not.toThrow();
    expect(() => validateConfig({ ...config, limits: { ...config.limits, maxBodyBytes: MAX_BODY_BYTES + 1 } })).toThrow(expect.objectContaining({ code: 'invalid_config', field: 'limits.maxBodyBytes' }));
  });

  // Two bodies at the ceiling, each byte of them quoted: 13 MB of short lines blocked the loop for seconds.
  it.each(['\n', '.\n', 'ж', '\u{1f525}', '=', 'x'])('the largest message of %j: at most 7 MB and 2 million lines to encode', async (piece) => {
    const body = piece.repeat(Math.floor(MAX_BODY_BYTES / Buffer.byteLength(piece)));
    const config = validateConfig({ ...testConfig(25), limits: { ...limits, maxBodyBytes: MAX_BODY_BYTES } });
    const raw = await buildRaw(config, checkMessage(testMessage({ text: body, html: body }), MAX_BODY_BYTES));
    expect(raw.length).toBeLessThan(7_000_000);
    expect(encodeBody(raw).length).toBeLessThan(8_000_000);
    expect(raw.toString('latin1').split('\n').length).toBeLessThan(2_001_000);
  }, 30_000);
});

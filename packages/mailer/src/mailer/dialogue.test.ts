// What `send` reports for every step and every class of answer, and that the report is never wrong about the message.
import { afterEach, describe, expect, it } from 'vitest';
import { testConfig, testMessage } from '../testing/config.ts';
import { startFakeSmtp, type FakeSmtp } from '../testing/fake-smtp.ts';
import { startScripted, type Cut, type ScriptOptions, type Scripted, type Step } from '../testing/scripted-smtp.ts';
import type { MailerConfig } from './config.ts';
import { MailerError } from './errors.ts';
import { createMailer, secret, type Mailer } from './index.ts';
import { encodeBody } from './smtp.ts';
import { DialogueError, Wire } from './wire.ts';

const servers: Scripted[] = [];
const fakes: FakeSmtp[] = [];
const mailers: Mailer[] = [];

afterEach(async () => {
  await Promise.all(mailers.splice(0).map((m) => m.close()));
  await Promise.all(fakes.splice(0).map((s) => s.close()));
  await Promise.all(servers.splice(0).map((s) => s.close()));
});

const FULL_PIPELINE = ['PIPELINING', '8BITMIME', 'SMTPUTF8', 'SIZE 10000000'];

/** `sent`, or what tells the failure apart: outcome, code, status, scope. */
async function report(options: ScriptOptions, config: Partial<MailerConfig> = {}): Promise<{ result: string; error: MailerError | undefined; server: Scripted }> {
  const server = await startScripted(options);
  servers.push(server);
  const mailer = createMailer(testConfig(server.port, config));
  mailers.push(mailer);
  try {
    const result = await mailer.send(testMessage());
    return { result: result.status, error: undefined, server };
  } catch (error) {
    if (!(error instanceof MailerError)) throw error;
    const status = error.smtpStatus === undefined ? '' : ` ${error.smtpStatus}`;
    return { result: `${error.outcome} ${error.code}${status} ${error.scope}`, error, server };
  }
}

/** The invariant of I1: no success for a refused message, no definite failure for an accepted one, no guess in between. */
function expectTrue(result: string, server: Scripted): void {
  if (result === 'sent') expect(server.accepted()).toBe(1);
  else if (!result.startsWith('unknown')) expect(server.accepted()).toBe(0);
}

const AUTH: Partial<MailerConfig> = { auth: { user: 'u', password: secret('p') } };
const TEMP = 'temporary protocol_error server';
const UNKNOWN = 'unknown protocol_error server';

type Row = readonly [Step, string, string];

const ROWS: readonly Row[] = [
  // step, first line of the answer, report
  ...(['greeting', 'ehlo'] as const).flatMap((step): Row[] => [
    [step, '250 x', step === 'ehlo' ? 'sent' : TEMP],
    [step, '220 x', step === 'greeting' ? 'sent' : TEMP],
    [step, '354 x', TEMP],
    [step, '421 x', 'temporary protocol_error 421 server'],
    [step, '451 x', 'temporary protocol_error 451 server'],
    [step, '500 x', 'temporary protocol_error 500 server'],
    [step, '554 x', 'temporary protocol_error 554 server'],
  ]),
  ['auth', '235 x', 'sent'],
  ['auth', '250 x', TEMP],
  ['auth', '334 x', TEMP],
  ['auth', '421 x', 'temporary auth_failed 421 server'],
  ['auth', '454 x', 'temporary auth_failed 454 server'],
  ['auth', '503 x', 'temporary auth_failed 503 server'],
  ['auth', '534 x', 'permanent auth_failed 534 server'],
  ['auth', '535 x', 'permanent auth_failed 535 server'],
  ['mail', '250 x', 'sent'],
  ['mail', '220 x', TEMP],
  ['mail', '354 x', TEMP],
  ['mail', '421 x', 'temporary rejected 421 server'],
  ['mail', '451 x', 'temporary rejected 451 server'],
  ['mail', '503 x', 'temporary rejected 503 server'],
  ['mail', '530 5.7.0 sign in', 'permanent rejected 530 server'],
  ['mail', '550 5.7.1 x', 'permanent rejected 550 server'],
  ['mail', '552 x', 'permanent rejected 552 message'],
  ['mail', '554 5.3.4 x', 'permanent rejected 554 message'],
  ['mail', '553 x', 'permanent rejected 553 server'],
  ['rcpt', '250 x', 'sent'],
  ['rcpt', '251 x', 'sent'],
  ['rcpt', '235 x', TEMP],
  ['rcpt', '354 x', TEMP],
  ['rcpt', '421 x', 'temporary rejected 421 server'],
  ['rcpt', '450 4.2.0 x', 'temporary rejected 450 message'],
  ['rcpt', '501 5.1.3 bad recipient syntax', 'permanent rejected 501 message'],
  ['rcpt', '501 x', 'permanent rejected 501 message'],
  ['rcpt', '500 x', 'permanent rejected 500 server'],
  ['mail', '501 x', 'permanent rejected 501 server'],
  ['rcpt', '503 x', 'temporary rejected 503 server'],
  ['rcpt', '550 5.1.1 x', 'permanent rejected 550 message'],
  ['rcpt', '550 x', 'permanent rejected 550 message'],
  ['rcpt', '554 5.7.1 relay access denied', 'permanent rejected 554 server'],
  ['data', '250 x', TEMP],
  ['data', '220 x', TEMP],
  ['data', '334 x', TEMP],
  ['data', '421 x', 'temporary rejected 421 server'],
  ['data', '451 x', 'temporary rejected 451 message'],
  ['data', '503 x', 'temporary rejected 503 server'],
  ['data', '554 x', 'permanent rejected 554 message'],
  ['data', '354 x', 'sent'],
  ['final', '250 x', 'sent'],
  ['final', '251 x', UNKNOWN],
  ['final', '220 x', UNKNOWN],
  ['final', '235 x', UNKNOWN],
  ['final', '334 x', UNKNOWN],
  ['final', '354 x', UNKNOWN],
  ['final', '421 x', 'temporary rejected 421 server'],
  ['final', '451 x', 'temporary rejected 451 message'],
  ['final', '503 x', 'temporary rejected 503 server'],
  ['final', '550 x', 'permanent rejected 550 message'],
  ['final', '554 5.7.1 x', 'permanent rejected 554 message'],
];

// What no server may say. Before the body it is temporary, after it nobody knows.
const GARBAGE = ['garbage', '', ' ', '2x0 hello', '99', '199 x', '600 x', '2500 x', '250x', '250\u00002', '250-a\r\n251 b', '250-a\r\n550 b', '250 a\rb'];

describe.each([
  ['without PIPELINING', []],
  ['with PIPELINING offered', FULL_PIPELINE],
] as const)('what send reports, %s', (_name, offered) => {
  const extensions = ['AUTH PLAIN', ...offered];

  it.each(ROWS)('%s answered with %j: %s', async (step, line, expected) => {
    const { result, error, server } = await report({ answers: { [step]: `${line}\r\n` }, extensions }, step === 'ehlo' ? {} : AUTH);
    expect(result).toBe(expected);
    if (error?.smtpStatus !== undefined) expect(error.smtpStatus).toBeGreaterThanOrEqual(400);
    const reached = result === 'sent' || step === 'final';
    expect(server.bodies).toHaveLength(reached ? 1 : 0);
    // Not one byte of the body was read as a command either.
    const last = server.commands.filter((c) => !/^(EHLO|AUTH|MAIL|RCPT|DATA$|QUIT$)/.test(c));
    expect(last).toEqual([]);
  });

  it.each(['greeting', 'ehlo', 'auth', 'mail', 'rcpt', 'data', 'final'] as const)('%s answered with something that is no reply', async (step) => {
    for (const line of GARBAGE) {
      const { result, server } = await report({ answers: { [step]: `${line}\r\n` }, extensions, accepts: false }, AUTH);
      expect([line, result]).toEqual([line, step === 'final' ? UNKNOWN : TEMP]);
      expect(server.bodies).toHaveLength(step === 'final' ? 1 : 0);
    }
  });

  it.each(['greeting', 'ehlo', 'auth', 'mail', 'rcpt', 'data', 'final', 'quit'] as const)('the connection closed instead of the answer to %s', async (step) => {
    const { result, server } = await report({ answers: { [step]: null }, extensions }, AUTH);
    const expected = step === 'quit' ? 'sent' : step === 'final' ? 'unknown connection_failed server' : 'temporary connection_failed server';
    expect(result).toBe(expected);
    if (step === 'quit') expect(server.accepted()).toBe(1);
  });

  it('a multi-line answer counts as one, with LF and with CRLF', async () => {
    for (const eol of ['\r\n', '\n']) {
      const answers = { greeting: `220-a${eol}220 b${eol}`, mail: `250-a${eol}250${eol}`, data: `354-a${eol}354 b${eol}`, final: `250-a${eol}250 b${eol}` };
      expect((await report({ answers, extensions })).result).toBe('sent');
      expect((await report({ answers: { ...answers, final: `550-5.1.1 a${eol}550 5.1.1 b${eol}` }, extensions })).result).toBe('permanent rejected 550 message');
    }
  });

  it('the announced size is used only when it is offered, nothing is pipelined, nothing is upgraded to 8 bits', async () => {
    const { server, result } = await report({ extensions });
    expect(result).toBe('sent');
    const size = /^MAIL FROM:<dozor@dozor\.example\.test>(?: SIZE=[0-9]+)?$/;
    expect(server.commands.map((c) => c.split(/[ :]/)[0])).toEqual(['EHLO', 'MAIL', 'RCPT', 'DATA', 'QUIT']);
    expect(server.commands[1]).toMatch(size);
    expect(server.commands[1]?.includes('SIZE=')).toBe(offered.length > 0);
  });

  it('answers cut at every byte are read the same', async () => {
    const cuts: Cut[] = ['bytes', ...Array.from({ length: 24 }, (_, i) => i + 1)];
    for (const cut of cuts) {
      expect([cut, (await report({ cut, extensions })).result]).toEqual([cut, 'sent']);
      expect([cut, (await report({ cut, extensions, answers: { final: '451 no\r\n' } })).result]).toEqual([cut, 'temporary rejected 451 message']);
      expect([cut, (await report({ cut, extensions, answers: { final: '550 no\r\n' } })).result]).toEqual([cut, 'permanent rejected 550 message']);
    }
  });
});

// ---- answers out of turn --------------------------------------------------------------------------------------------------

const EXTRAS = ['250 extra\r\n', '354 extra\r\n', '451 extra\r\n', '550 extra\r\n', '250 extra\r\n250 extra\r\n', '250 extra\r\n354 extra\r\n', '354 extra\r\n250 extra\r\n', '250 extra\r\n354 extra\r\n250 extra\r\n', '\r\n', 'x'];
const FINALS = ['250 queued\r\n', '451 no\r\n', '550 no\r\n'];
const PLAIN: Record<'mail' | 'rcpt' | 'data', string> = { mail: '250 ok\r\n', rcpt: '250 ok\r\n', data: '354 go\r\n' };

describe('answers that nobody asked for', () => {
  // The whole product: where, what, what the server really decided, how the bytes were cut, with and without PIPELINING.
  it.each(['mail', 'rcpt', 'data', 'final'] as const)('around the answer to %s: the report is never wrong', async (step) => {
    for (const extra of EXTRAS) {
      for (const final of FINALS) {
        const accepts = final.startsWith('2');
        const own = step === 'final' ? final : PLAIN[step];
        for (const order of ['before', 'after'] as const) {
          for (const cut of ['whole', 'bytes'] as const) {
            for (const offered of [[], FULL_PIPELINE]) {
              const answers: ScriptOptions['answers'] = { final, [step]: order === 'before' ? extra + own : own + extra };
              const { result, server } = await report({ answers, accepts, cut, extensions: offered });
              const label = `${step} ${order} ${JSON.stringify(extra)} final ${final.trim()} ${cut} ${offered.length}: ${result}, accepted ${server.accepted()}`;
              if (result === 'sent' && server.accepted() !== 1) expect.fail(label);
              if (!result.startsWith('unknown') && result !== 'sent' && server.accepted() !== 0) expect.fail(label);
            }
            await Promise.all(mailers.splice(0).map((m) => m.close()));
            await Promise.all(servers.splice(0).map((s) => s.close()));
          }
        }
      }
    }
  }, 120_000);

  it.each(['greeting', 'ehlo', 'mail', 'rcpt', 'data', 'final'] as const)('some turns of the event loop after the answer to %s', async (step) => {
    for (const bytes of EXTRAS) {
      for (const final of FINALS) {
        for (const delayTurns of [0, 1, 2, 3, 5]) {
          const { result, server } = await report({ answers: { final }, accepts: final.startsWith('2'), later: { step, bytes, delayTurns } });
          expectTrue(result, server);
        }
        await Promise.all(mailers.splice(0).map((m) => m.close()));
        await Promise.all(servers.splice(0).map((s) => s.close()));
      }
    }
  }, 120_000);

  it.each([
    ['354 twice', { data: '354 go\r\n354 go\r\n' }],
    ['354 and the result in one segment', { data: '354 go\r\n250 queued\r\n' }],
    ['a result before 354', { data: '250 queued\r\n354 go\r\n' }],
    ['one byte after 354', { data: '354 go\r\nx' }],
    ['an extra 250 after MAIL', { mail: '250 ok\r\n250 ok\r\n' }],
    ['250 and 354 after RCPT', { rcpt: '250 ok\r\n250 ok\r\n354 go\r\n' }],
    ['250 to DATA', { data: '250 ok\r\n' }],
  ] as const)('%s in one segment: not a byte of the body is sent', async (_name, answers) => {
    for (const offered of [[], FULL_PIPELINE]) {
      const { result, server } = await report({ answers: { ...answers, final: '550 no\r\n' }, extensions: offered });
      expect(result).toBe(TEMP);
      expect(server.bodies).toEqual([]);
      expect(server.commands.filter((c) => !/^(EHLO|MAIL|RCPT|DATA$)/.test(c))).toEqual([]);
    }
  });

  it('a large body is complete before the answer counts, in many sends', async () => {
    const huge = { limits: { maxConcurrentSends: 1, maxServerResponseBytes: 4096, maxBodyBytes: 1_000_000 }, timeouts: { totalTimeoutMs: 30_000, connectTimeoutMs: 10_000, greetingTimeoutMs: 10_000, idleTimeoutMs: 10_000, closeTimeoutMs: 10_000 } };
    for (let i = 0; i < 5; i++) {
      const server = await startScripted();
      servers.push(server);
      const mailer = createMailer(testConfig(server.port, huge));
      mailers.push(mailer);
      await mailer.send(testMessage({ text: 'y'.repeat(700_000), html: undefined }));
      expect(server.bodies[0]?.length).toBeGreaterThan(700_000);
    }
  });

  // The answer to QUIT; what is reported after a final 250, and after a final 451 or 550 (`stands`: the refusal as it is).
  it.each([
    ['221 bye\r\n', 'sent', 'stands'],
    ['221-bye\r\n221 bye\r\n', 'sent', 'stands'],
    ['200 bye\r\n', 'sent', UNKNOWN],
    ['250 bye\r\n', 'sent', UNKNOWN],
    ['299 bye\r\n', 'sent', UNKNOWN],
    ['300 x\r\n', UNKNOWN, UNKNOWN],
    ['354 x\r\n', UNKNOWN, UNKNOWN],
    ['421 x\r\n', UNKNOWN, UNKNOWN],
    ['451 x\r\n', UNKNOWN, UNKNOWN],
    ['500 x\r\n', UNKNOWN, UNKNOWN],
    ['550 x\r\n', UNKNOWN, UNKNOWN],
    ['garbage\r\n', UNKNOWN, UNKNOWN],
    ['\r\n', UNKNOWN, UNKNOWN],
    ['221 bye\r\n\r\n', UNKNOWN, UNKNOWN],
    ['250 bye\r\n\r\n', UNKNOWN, UNKNOWN],
    ['250 queued\r\n221 bye\r\n', UNKNOWN, UNKNOWN],
    ['199 x\r\n', UNKNOWN, UNKNOWN],
  ] as const)('QUIT answered with %j: %s after a success, %s after a refusal', async (quit, success, refused) => {
    const { result, server } = await report({ answers: { quit } });
    expect(result).toBe(success);
    expect(server.accepted()).toBe(1);
    for (const [final, as] of [
      ['451 no\r\n', 'temporary rejected 451 message'],
      ['550 no\r\n', 'permanent rejected 550 message'],
    ] as const) {
      expect((await report({ answers: { quit, final } })).result).toBe(refused === 'stands' ? as : refused);
    }
  });

  // A 2xx to QUIT may be the answer of an earlier command: what follows it tells.
  it.each([
    ['221 bye\r\n', 'sent'],
    ['250 x\r\n', UNKNOWN],
    ['354 x\r\n', UNKNOWN],
    ['451 no\r\n', UNKNOWN],
    ['550 no\r\n', UNKNOWN],
    ['garbage\r\n', UNKNOWN],
  ] as const)('QUIT answered with 250 and then with %j: %s', async (bytes, expected) => {
    for (const delayTurns of [1, 3, 10]) {
      const { result } = await report({ answers: { quit: '250 x\r\n' }, later: { step: 'quit', bytes, delayTurns } });
      // In one segment with the first answer it is out of turn.
      if (result !== UNKNOWN || delayTurns === 10) expect([delayTurns, result]).toEqual([delayTurns, expected]);
    }
  });

  it('QUIT without an answer says nothing: the result stands', async () => {
    const timeouts = { totalTimeoutMs: 5000, connectTimeoutMs: 2000, greetingTimeoutMs: 2000, idleTimeoutMs: 2000, closeTimeoutMs: 50 };
    expect((await report({ answers: { quit: '' } }, { timeouts })).result).toBe('sent');
    expect((await report({ answers: { quit: '', final: '451 no\r\n' } }, { timeouts })).result).toBe('temporary rejected 451 message');
    expect((await report({ answers: { quit: '', final: '550 no\r\n' } }, { timeouts })).result).toBe('permanent rejected 550 message');
  });
});

describe('sign-in', () => {
  it('LOGIN when PLAIN is not offered', async () => {
    const { result, server } = await report({ extensions: ['AUTH LOGIN CRAM-MD5'], auth: ['334 VXNlcm5hbWU6\r\n', '334 UGFzc3dvcmQ6\r\n', '235 ok\r\n'] }, AUTH);
    expect(result).toBe('sent');
    expect(server.commands.slice(1, 4)).toEqual(['AUTH LOGIN', 'dQ==', 'cA==']);
  });

  it.each([
    ['LOGIN refused at the start', ['504 no\r\n'], 'permanent auth_failed 504 server', 1],
    ['LOGIN refused after the name', ['334 a\r\n', '535 no\r\n'], 'permanent auth_failed 535 server', 2],
    ['LOGIN refused for now', ['334 a\r\n', '334 b\r\n', '454 no\r\n'], 'temporary auth_failed 454 server', 3],
    ['LOGIN accepted before the password', ['334 a\r\n', '235 ok\r\n'], TEMP, 2],
  ] as const)('%s', async (_name, auth, expected, lines) => {
    const { result, server } = await report({ extensions: ['AUTH LOGIN'], auth }, AUTH);
    expect(result).toBe(expected);
    expect(server.commands).toHaveLength(1 + lines);
  });

  it('a server that offers only CRAM-MD5 gets no credentials', async () => {
    const { result, server } = await report({ extensions: ['AUTH CRAM-MD5'] }, AUTH);
    expect(result).toBe('permanent auth_failed server');
    expect(server.commands).toHaveLength(1);
  });

  it('the old form AUTH=PLAIN is understood', async () => {
    expect((await report({ extensions: ['AUTH=PLAIN LOGIN'] }, AUTH)).result).toBe('sent');
  });
});

describe('the idle time and the greeting time', () => {
  const slowly = async (which: 'greeting' | 'ehlo', timeouts: MailerConfig['timeouts']): Promise<unknown> => {
    const server = await startFakeSmtp({
      raw: (socket) => {
        let left = [...(which === 'greeting' ? '220 slow and slower\r\n' : '250 slow and slower\r\n')];
        const drip = setInterval(() => {
          const byte = left.shift();
          if (byte === undefined || socket.destroyed) clearInterval(drip);
          else socket.write(byte);
        }, 50);
        if (which === 'ehlo') {
          left = [];
          socket.write('220 fake.test\r\n');
        }
        socket.on('close', () => clearInterval(drip));
        // The end of the body may come in a chunk of its own: it is searched in all that was received.
        let received = '';
        socket.on('data', (chunk: Buffer) => {
          const text = chunk.toString('latin1');
          received += text;
          if (/^EHLO/.test(text) && which === 'ehlo') {
            const line = [...`250 ${'slow '.repeat(24)}\r\n`];
            const again = setInterval(() => {
              const byte = line.shift();
              if (byte === undefined || socket.destroyed) clearInterval(again);
              else socket.write(byte);
            }, 50);
          } else if (/^EHLO|^MAIL|^RCPT/.test(text)) socket.write('250 ok\r\n');
          else if (text === 'DATA\r\n') socket.write('354 go\r\n');
          else if (text === 'QUIT\r\n') socket.end('221 bye\r\n');
          else if (received.endsWith('\r\n.\r\n')) socket.write('250 queued\r\n');
        });
      },
    });
    fakes.push(server);
    const mailer = createMailer(testConfig(server.port, { timeouts }));
    mailers.push(mailer);
    return mailer.send(testMessage()).then(
      (r) => r.status,
      (error: unknown) => error,
    );
  };
  // The greeting takes about a second byte by byte, the answer to EHLO about six; a byte comes every 50 ms.
  const base = { totalTimeoutMs: 30_000, connectTimeoutMs: 10_000, greetingTimeoutMs: 10_000, idleTimeoutMs: 10_000, closeTimeoutMs: 10_000 };

  it('the idle time starts again with every byte', async () => {
    // 3 s idle against 50 ms between bytes survives a stalled loop; against an answer of 6 s it holds only if it starts again.
    expect(await slowly('ehlo', { ...base, idleTimeoutMs: 3000 })).toBe('sent');
  }, 40_000);

  it('the greeting time does not', async () => {
    expect(await slowly('greeting', { ...base, greetingTimeoutMs: 400 })).toMatchObject({ code: 'timeout', outcome: 'temporary', stage: 'connect' });
  }, 40_000);

  it('the total time ends both', async () => {
    expect(await slowly('ehlo', { ...base, totalTimeoutMs: 400, connectTimeoutMs: 400, greetingTimeoutMs: 400, idleTimeoutMs: 400, closeTimeoutMs: 400 })).toMatchObject({ code: 'timeout', outcome: 'temporary' });
  }, 40_000);
});

describe('the last line of defence', () => {
  it.each(['RCPT TO:<a@b.test>\r\nRCPT TO:<c@d.test>', 'NOOP\n', 'NOOP\r', 'NOOP\u0000', 'NOOP ж', ''])('a command that is not one line of ASCII (%j) does not leave', async (line) => {
    const server = await startScripted();
    servers.push(server);
    const wire = new Wire(4096);
    await wire.connect('127.0.0.1', server.port, 5000);
    const error: unknown = await wire.command(line, 5000).catch((caught: unknown) => caught);
    expect(error).toBeInstanceOf(DialogueError);
    expect(error).toMatchObject({ failure: { code: 'internal_error' } });
    await wire.close();
    expect(server.commands).toEqual([]);
  });

  it('a body that is not 7-bit text does not leave, lines end with CRLF, dots are doubled, the end is not marked', () => {
    for (const bad of ['\u0000', '\u0080', 'ÿ']) expect(() => encodeBody(Buffer.from(`a${bad}`, 'latin1'))).toThrow();
    const encode = (text: string): string => encodeBody(Buffer.from(text, 'latin1')).toString('latin1');
    expect(encode('.a\n.b\r.c\r\n..d\r\n\r\n.\r\n')).toBe('..a\r\n..b\r\n..c\r\n...d\r\n\r\n..\r\n');
    expect(encode('a')).toBe('a\r\n');
    expect(encode('a.b\n')).toBe('a.b\r\n');
    expect(encode('\r\n.\r\n.\r\n\n\r\r')).toBe('\r\n..\r\n..\r\n\r\n\r\n\r\n');
  });
});

describe('the announced limit', () => {
  it.each([
    ['SIZE 100', 'permanent message_too_large message'],
    ['SIZE 0', 'sent'],
    ['SIZE', 'sent'],
    ['SIZE abc', 'sent'],
    ['SIZE 99999999999999999999', 'sent'],
  ])('%s', async (line, expected) => {
    expect((await report({ extensions: [line] })).result).toBe(expected);
  });
});

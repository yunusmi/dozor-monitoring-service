// Test-only SMTP server that works strictly in order like a real one (it also reads commands that came early) but answers each
// step with exactly the bytes of the script, cut into segments as told. It knows what it really decided about the message.
import net from 'node:net';
import tls from 'node:tls';
import type { TlsMaterial } from './tls-material.ts';

export type Step = 'greeting' | 'ehlo' | 'starttls' | 'auth' | 'mail' | 'rcpt' | 'data' | 'final' | 'quit';

/** How the bytes of one answer leave: together, every byte alone, or in two parts cut at this byte. */
export type Cut = 'whole' | 'bytes' | number;

export interface ScriptOptions {
  /** The answer of a step in bytes, line ends included; `null` closes the connection instead. */
  readonly answers?: Partial<Record<Step, string | null>>;
  /** Answers to the lines of AUTH, in order (`auth` is the answer to the first when this is missing). */
  readonly auth?: readonly string[];
  /** Lines of the EHLO answer besides the name. */
  readonly extensions?: readonly string[];
  readonly cut?: Cut;
  /** What the server really does with a complete message; default: the first line of its final answer tells. */
  readonly accepts?: boolean;
  /** Bytes sent on their own `delayTurns` turns of the event loop after the answer of the step. */
  readonly later?: { readonly step: Step; readonly bytes: string; readonly delayTurns: number };
  readonly implicitTls?: TlsMaterial;
  readonly startTls?: TlsMaterial;
}

export interface Scripted {
  readonly port: number;
  readonly commands: string[];
  /** The complete bodies received. */
  readonly bodies: string[];
  /** Complete messages the server answered with its own 2xx to the final dot. */
  readonly accepted: () => number;
  readonly close: () => Promise<void>;
}

const DEFAULTS: Record<Step, string> = {
  greeting: '220 fake.test ESMTP\r\n',
  ehlo: '',
  starttls: '220 ready\r\n',
  auth: '235 ok\r\n',
  mail: '250 2.1.0 ok\r\n',
  rcpt: '250 2.1.5 ok\r\n',
  data: '354 go on\r\n',
  final: '250 2.0.0 queued\r\n',
  quit: '221 bye\r\n',
};

export function turns(count: number): Promise<void> {
  return new Promise((resolve) => {
    const next = (left: number): void => {
      if (left <= 0) resolve();
      else setImmediate(() => next(left - 1));
    };
    next(count);
  });
}

export async function startScripted(options: ScriptOptions = {}): Promise<Scripted> {
  const commands: string[] = [];
  const bodies: string[] = [];
  const sockets = new Set<net.Socket>();
  let accepted = 0;

  const session = (initial: net.Socket): void => {
    let socket = initial;
    let buffer = '';
    let inBody = false;
    let authLine = -1;
    let out: Promise<void> = Promise.resolve();
    let running = false;

    const write = async (bytes: string): Promise<void> => {
      const cut = options.cut ?? 'whole';
      const parts = cut === 'whole' ? [bytes] : cut === 'bytes' ? [...bytes] : [bytes.slice(0, cut % bytes.length), bytes.slice(cut % bytes.length)];
      for (const part of parts) {
        if (part === '' || socket.destroyed) continue;
        socket.write(part, 'latin1');
        if (parts.length > 1) await turns(2);
      }
    };
    const answer = (step: Step, own?: string): Promise<void> => {
      const scripted = options.answers?.[step];
      out = out.then(async () => {
        if (scripted === null) {
          socket.destroy();
          return;
        }
        await write(scripted ?? own ?? DEFAULTS[step]);
        const { later } = options;
        if (later?.step === step) void turns(later.delayTurns).then(() => void (socket.destroyed ? undefined : socket.write(later.bytes, 'latin1')));
      });
      return out;
    };

    const onLine = async (line: string): Promise<void> => {
      commands.push(line);
      const upper = line.toUpperCase();
      if (authLine >= 0) {
        authLine++;
        const reply = options.auth?.[authLine] ?? '';
        await answer('auth', reply);
        if (!reply.startsWith('3')) authLine = -1;
      } else if (upper.startsWith('EHLO')) {
        await answer('ehlo', ['250-fake.test', ...(options.extensions ?? []).map((e) => `250-${e}`), '250 HELP'].join('\r\n') + '\r\n');
      } else if (upper === 'STARTTLS') {
        await answer('starttls');
        const material = options.startTls;
        if (material !== undefined && options.answers?.starttls === undefined) {
          socket.removeAllListeners('data');
          const plain = socket;
          socket = new tls.TLSSocket(plain, { isServer: true, key: material.key, cert: material.cert });
          adopt(socket);
        }
      } else if (upper.startsWith('AUTH')) {
        await answer('auth', options.auth?.[0]);
        if (options.auth?.[0]?.startsWith('3')) authLine = 0;
      } else if (upper.startsWith('MAIL')) await answer('mail');
      else if (upper.startsWith('RCPT')) await answer('rcpt');
      else if (upper === 'DATA') {
        inBody = (options.answers?.data ?? DEFAULTS.data).split('\r\n').some((l) => l.startsWith('354'));
        await answer('data');
      } else if (upper === 'QUIT') await answer('quit');
      else await answer('quit', '500 unknown\r\n');
    };

    const work = async (): Promise<void> => {
      if (running) return;
      running = true;
      for (;;) {
        const end = buffer.indexOf(inBody ? '\r\n.\r\n' : '\r\n');
        if (end === -1 || socket.destroyed) break;
        const text = buffer.slice(0, end);
        buffer = buffer.slice(end + (inBody ? 5 : 2));
        if (inBody) {
          inBody = false;
          bodies.push(text);
          if (options.accepts ?? (options.answers?.final ?? DEFAULTS.final).startsWith('2')) accepted++;
          await answer('final');
        } else await onLine(text);
      }
      running = false;
    };

    const adopt = (s: net.Socket): void => {
      sockets.add(s);
      s.on('close', () => sockets.delete(s));
      s.on('error', () => undefined);
      s.setNoDelay(true);
      s.on('data', (chunk: Buffer) => {
        buffer += chunk.toString('latin1');
        void work();
      });
    };
    adopt(socket);
    void answer('greeting');
  };

  const material = options.implicitTls;
  const server: net.Server =
    material === undefined ? net.createServer(session) : tls.createServer({ key: material.key, cert: material.cert }, session);
  if (material !== undefined) server.on('tlsClientError', () => undefined);
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const address = server.address();
  if (address === null || typeof address === 'string') throw new Error('no address');
  return {
    port: address.port,
    commands,
    bodies,
    accepted: () => accepted,
    close: async () => {
      for (const s of sockets) s.destroy();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    },
  };
}

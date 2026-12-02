// A tiny fake Redis (RESP2) on 127.0.0.1 for tests.
import { createServer, type Server, type Socket } from 'node:net';
import { TLSSocket } from 'node:tls';
import { testPki, type Issued } from '../data-shared/testing/pki.ts';

export interface FakeRedisOptions {
  readonly mode?: 'ok' | 'hang' | 'bad-ping' | 'drop';
  readonly tls?: boolean;
  // Certificate of the server; the one of testPki() when absent.
  readonly identity?: Issued;
  readonly tlsMaxVersion?: 'TLSv1.2' | 'TLSv1.3';
  // When set, every command except AUTH needs a successful AUTH first.
  readonly password?: string;
  // An ACL user: AUTH needs this name with the password.
  readonly username?: string;
  // Commands (upper case) answered with -NOPERM, as an ACL user without the right would get.
  readonly denied?: readonly string[];
  // Raw INFO text (without the bulk string framing); defaults to a healthy instance.
  readonly info?: string;
  // A bulk reply of this size for INFO, to test bounds.
  readonly infoBytes?: number;
}

export interface FakeRedis {
  readonly port: number;
  readonly commands: string[][];
  readonly connections: () => number;
  readonly open: () => number;
  setInfo(text: string): void;
  close(): Promise<void>;
}

export function infoText(fields: Readonly<Record<string, string | number>>): string {
  const base: Record<string, string | number> = {
    redis_version: '7.4.1',
    used_memory: 1000,
    maxmemory: 4000,
    keyspace_hits: 90,
    keyspace_misses: 10,
    ...fields,
  };
  return `# Server\r\n${Object.entries(base)
    .map(([k, v]) => `${k}:${v}`)
    .join('\r\n')}\r\n`;
}

// Returns the parsed command and how many bytes it used, or null if incomplete.
function parseCommand(buf: Buffer): { args: string[]; used: number } | null {
  if (buf.length === 0) return null;
  if (buf[0] !== 0x2a) {
    const end = buf.indexOf('\r\n');
    if (end < 0) return null;
    return { args: buf.subarray(0, end).toString().split(' '), used: end + 2 };
  }
  const lineEnd = buf.indexOf('\r\n');
  if (lineEnd < 0) return null;
  const count = Number(buf.subarray(1, lineEnd).toString());
  let pos = lineEnd + 2;
  const args: string[] = [];
  for (let i = 0; i < count; i += 1) {
    const e = buf.indexOf('\r\n', pos);
    if (e < 0) return null;
    const len = Number(buf.subarray(pos + 1, e).toString());
    pos = e + 2;
    if (buf.length < pos + len + 2) return null;
    args.push(buf.subarray(pos, pos + len).toString());
    pos += len + 2;
  }
  return { args, used: pos };
}

export async function startFakeRedis(options: FakeRedisOptions = {}): Promise<FakeRedis> {
  const mode = options.mode ?? 'ok';
  const commands: string[][] = [];
  const sockets = new Set<Socket>();
  let connections = 0;
  let info = options.info ?? infoText({});

  const handle = (raw: Socket): void => {
    connections += 1;
    sockets.add(raw);
    raw.on('close', () => sockets.delete(raw));
    raw.on('error', () => undefined);
    const socket: Socket =
      options.tls === true
        ? new TLSSocket(raw, {
            isServer: true,
            cert: (options.identity ?? testPki().server).certPem,
            key: (options.identity ?? testPki().server).keyPem,
            ...(options.tlsMaxVersion !== undefined ? { maxVersion: options.tlsMaxVersion } : {}),
          })
        : raw;
    socket.on('error', () => undefined);
    if (mode === 'drop') {
      socket.destroy();
      return;
    }
    let buffer: Buffer = Buffer.alloc(0);
    let authed = options.password === undefined;
    socket.on('data', (chunk: Buffer) => {
      if (mode === 'hang') return;
      buffer = Buffer.concat([buffer, chunk]);
      for (;;) {
        const parsed = parseCommand(buffer);
        if (parsed === null) return;
        buffer = buffer.subarray(parsed.used);
        const [first = '', ...rest] = parsed.args;
        const name = first.toUpperCase();
        commands.push([name, ...rest]);
        if (name === 'AUTH') {
          const user = rest.length === 2 ? rest[0] : 'default';
          const pass = rest.length === 2 ? rest[1] : rest[0];
          if (options.password === undefined) {
            socket.write('-ERR AUTH <password> called without any password configured for the default user.\r\n');
          } else if (pass === options.password && user === (options.username ?? 'default')) {
            authed = true;
            socket.write('+OK\r\n');
          } else {
            socket.write(`-WRONGPASS invalid username-password pair or user is disabled. (${pass ?? ''})\r\n`);
          }
        } else if (!authed) {
          socket.write('-NOAUTH Authentication required.\r\n');
        } else if (options.denied?.includes(name) === true) {
          socket.write(`-NOPERM User app has no permissions to run the '${name.toLowerCase()}' command\r\n`);
        } else if (name === 'PING') {
          socket.write(mode === 'bad-ping' ? '+NOTPONG\r\n' : '+PONG\r\n');
        } else if (name === 'INFO') {
          const text =
            options.infoBytes !== undefined ? `# Big\r\nx:${'y'.repeat(options.infoBytes)}\r\n` : info;
          socket.write(`$${Buffer.byteLength(text)}\r\n${text}\r\n`);
        } else if (name === 'QUIT') {
          socket.write('+OK\r\n');
          socket.end();
        } else {
          socket.write(`-ERR unknown command '${name}'\r\n`);
        }
      }
    });
  };

  const server: Server = createServer(handle);
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const address = server.address();
  if (address === null || typeof address === 'string') throw new Error('fake redis: no port');
  return {
    port: address.port,
    commands,
    connections: () => connections,
    open: () => sockets.size,
    setInfo: (text) => {
      info = text;
    },
    close: async () => {
      for (const s of sockets) s.destroy();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    },
  };
}

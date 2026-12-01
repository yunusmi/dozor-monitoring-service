// A tiny fake PostgreSQL server on 127.0.0.1 for tests: just enough of the wire protocol for the checker.
import { createHash, createHmac, pbkdf2Sync } from 'node:crypto';
import { createServer, type Server, type Socket } from 'node:net';
import { TLSSocket } from 'node:tls';
import { testPki, type Issued } from '../data-shared/testing/pki.ts';

export type FakeMode = 'ok' | 'hang' | 'statement-timeout' | 'bad-probe' | 'drop-after-startup';

export interface FakePgOptions {
  readonly mode?: FakeMode;
  readonly tls?: boolean;
  // Requires this cleartext password; a wrong one is answered with an error that echoes it (to test redaction).
  readonly password?: string;
  // How the password is asked for (cleartext when absent). 'scram-unproven': the server skips the proof that it knows the password.
  readonly auth?: 'cleartext' | 'scram' | 'scram-wrong-signature' | 'scram-unproven';
  readonly iterations?: number;
  // SQLSTATE the server answers the startup with.
  readonly startupError?: string;
  // SQLSTATE the server answers this statement with.
  readonly failOn?: { readonly sql: string; readonly code: string };
  readonly database?: string;
  readonly serverVersion?: string;
  // Certificate of the server; the one of testPki() when absent.
  readonly identity?: Issued;
  readonly tlsMaxVersion?: 'TLSv1.2' | 'TLSv1.3';
}

export interface FakePg {
  readonly port: number;
  readonly queries: string[];
  // Parameters of the last startup message.
  readonly startup: () => readonly string[];
  // The server saw the Terminate message.
  readonly terminated: () => boolean;
  readonly connections: () => number;
  readonly open: () => number;
  close(): Promise<void>;
}

function message(type: string, body: Buffer): Buffer {
  const header = Buffer.alloc(5);
  header.write(type, 0, 'latin1');
  header.writeInt32BE(body.length + 4, 1);
  return Buffer.concat([header, body]);
}

function cstring(text: string): Buffer {
  return Buffer.from(`${text}\0`, 'utf8');
}

function int32(value: number): Buffer {
  const b = Buffer.alloc(4);
  b.writeInt32BE(value);
  return b;
}

function errorResponse(code: string, text: string): Buffer {
  return message('E', Buffer.concat([Buffer.from('S'), cstring('ERROR'), Buffer.from('C'), cstring(code), Buffer.from('M'), cstring(text), Buffer.from([0])]));
}

function ready(status: 'I' | 'T'): Buffer {
  return message('Z', Buffer.from(status));
}

function rowResult(value: string, tag: string, oid: number): Buffer {
  const field = Buffer.concat([cstring('?column?'), int32(0), Buffer.alloc(2), int32(oid), Buffer.from([0xff, 0xff]), int32(-1), Buffer.alloc(2)]);
  const description = message('T', Buffer.concat([Buffer.from([0, 1]), field]));
  const data = Buffer.from(value, 'utf8');
  const row = message('D', Buffer.concat([Buffer.from([0, 1]), int32(data.length), data]));
  return Buffer.concat([description, row, message('C', cstring(tag))]);
}

export async function startFakePg(options: FakePgOptions = {}): Promise<FakePg> {
  const mode = options.mode ?? 'ok';
  const queries: string[] = [];
  const sockets = new Set<Socket>();
  let connections = 0;
  let startup: readonly string[] = [];
  let terminated = false;
  const hmac = (key: Buffer, text: string): Buffer => createHmac('sha256', key).update(text).digest();

  const serve = (raw: Socket): void => {
    connections += 1;
    sockets.add(raw);
    raw.on('close', () => sockets.delete(raw));
    raw.on('error', () => undefined);
    let active: Socket = raw;
    let buffer = Buffer.alloc(0);
    let startedUp = false;
    let awaitingPassword = false;
    let scram: { first: string; server: string } | null = null;

    const send = (data: Buffer): void => {
      active.write(data);
    };
    const finishStartup = (): void => {
      send(
        Buffer.concat([
          message('R', int32(0)),
          message('S', Buffer.concat([cstring('server_version'), cstring(options.serverVersion ?? '16.4')])),
          message('K', Buffer.concat([int32(1), int32(2)])),
          ready('I'),
        ]),
      );
    };
    const handleQuery = (sql: string): void => {
      queries.push(sql);
      if (options.failOn?.sql === sql) {
        send(Buffer.concat([errorResponse(options.failOn.code, 'failed, secret-server-text'), ready('T')]));
      } else if (mode === 'statement-timeout' && sql === 'SELECT 1') {
        send(Buffer.concat([errorResponse('57014', 'canceling statement due to statement timeout'), ready('T')]));
      } else if (sql === 'BEGIN TRANSACTION READ ONLY') {
        send(Buffer.concat([message('C', cstring('BEGIN')), ready('T')]));
      } else if (/^SET LOCAL statement_timeout = \d+$/.test(sql)) {
        send(Buffer.concat([message('C', cstring('SET')), ready('T')]));
      } else if (sql === 'SELECT 1') {
        send(Buffer.concat([rowResult(mode === 'bad-probe' ? '2' : '1', 'SELECT 1', 23), ready('T')]));
      } else if (sql === 'SHOW server_version') {
        send(Buffer.concat([rowResult(options.serverVersion ?? '16.4', 'SHOW', 25), ready('T')]));
      } else if (sql === 'ROLLBACK') {
        send(Buffer.concat([message('C', cstring('ROLLBACK')), ready('I')]));
      } else {
        send(Buffer.concat([errorResponse('42601', 'unexpected statement'), ready('T')]));
      }
    };
    const pump = (): void => {
      for (;;) {
        if (!startedUp) {
          if (buffer.length < 8) return;
          const length = buffer.readInt32BE(0);
          if (buffer.length < length) return;
          const code = buffer.readInt32BE(4);
          const frame = buffer.subarray(0, length);
          buffer = buffer.subarray(length);
          if (code === 80877103) {
            if (options.tls === true) {
              send(Buffer.from('S'));
              const secure = new TLSSocket(active, {
                isServer: true,
                cert: (options.identity ?? testPki().server).certPem,
                key: (options.identity ?? testPki().server).keyPem,
                ...(options.tlsMaxVersion !== undefined ? { maxVersion: options.tlsMaxVersion } : {}),
              });
              secure.on('error', () => undefined);
              secure.on('data', (chunk: Buffer) => {
                buffer = Buffer.concat([buffer, chunk]);
                pump();
              });
              active.removeAllListeners('data');
              active = secure;
            } else {
              send(Buffer.from('N'));
            }
            continue;
          }
          startedUp = true;
          const text = frame.subarray(8).toString('utf8');
          const params = text.split('\0');
          startup = params;
          if (options.startupError !== undefined) {
            send(errorResponse(options.startupError, 'refused, secret-server-text'));
            active.end();
            return;
          }
          const dbIndex = params.indexOf('database');
          const database = dbIndex >= 0 ? params[dbIndex + 1] : undefined;
          if (mode === 'hang') return;
          if (mode === 'drop-after-startup') {
            active.destroy();
            return;
          }
          if (options.database !== undefined && database !== options.database) {
            send(errorResponse('3D000', `database "${database ?? ''}" does not exist`));
            active.end();
            return;
          }
          if (options.password !== undefined) {
            awaitingPassword = true;
            const scramWanted = options.auth !== undefined && options.auth !== 'cleartext';
            send(scramWanted ? message('R', Buffer.concat([int32(10), cstring('SCRAM-SHA-256-PLUS'), cstring('SCRAM-SHA-256'), Buffer.from([0])])) : message('R', int32(3)));
          } else {
            finishStartup();
          }
          continue;
        }
        if (buffer.length < 5) return;
        const type = String.fromCharCode(buffer[0] ?? 0);
        const length = buffer.readInt32BE(1);
        if (buffer.length < length + 1) return;
        const body = buffer.subarray(5, length + 1);
        buffer = buffer.subarray(length + 1);
        if (awaitingPassword && type === 'p' && options.auth !== undefined && options.auth !== 'cleartext') {
          const salt = Buffer.from('0123456789abcdef');
          const iterations = options.iterations ?? 4096;
          if (scram === null) {
            const bare = body.subarray(body.indexOf(0) + 5).toString('utf8').replace(/^n,,/, '');
            const nonce = /r=(.+)$/.exec(bare)?.[1] ?? '';
            scram = { first: bare, server: `r=${nonce}server,s=${salt.toString('base64')},i=${iterations}` };
            send(options.auth === 'scram-unproven' ? Buffer.concat([message('R', int32(0)), ready('I')]) : message('R', Buffer.concat([int32(11), Buffer.from(scram.server)])));
          } else {
            const final = body.toString('utf8');
            const [withoutProof = '', proof = ''] = final.split(',p=');
            const salted = pbkdf2Sync(options.password ?? '', salt, iterations, 32, 'sha256');
            const authMessage = `${scram.first},${scram.server},${withoutProof}`;
            const clientKey = hmac(salted, 'Client Key');
            const signature = hmac(createHash('sha256').update(clientKey).digest(), authMessage);
            const expected = Buffer.from(clientKey.map((byte, i) => byte ^ (signature[i] ?? 0))).toString('base64');
            if (proof !== expected) {
              send(errorResponse('28P01', 'password authentication failed'));
              active.end();
              return;
            }
            awaitingPassword = false;
            const own = hmac(hmac(salted, options.auth === 'scram' ? 'Server Key' : 'Wrong Key'), authMessage).toString('base64');
            send(message('R', Buffer.concat([int32(12), Buffer.from(`v=${own}`)])));
            finishStartup();
          }
        } else if (awaitingPassword && type === 'p') {
          awaitingPassword = false;
          const given = body.toString('utf8').replace(/\0$/, '');
          if (given === options.password) finishStartup();
          else {
            send(errorResponse('28P01', `password authentication failed, password was "${given}"`));
            active.end();
            return;
          }
        } else if (type === 'Q') {
          handleQuery(body.toString('utf8').replace(/\0$/, ''));
        } else if (type === 'X') {
          terminated = true;
          active.end();
          return;
        }
      }
    };
    raw.on('data', (chunk: Buffer) => {
      buffer = Buffer.concat([buffer, chunk]);
      pump();
    });
  };

  const server: Server = createServer(serve);
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const address = server.address();
  if (address === null || typeof address === 'string') throw new Error('fake pg: no port');
  return {
    port: address.port,
    queries,
    startup: () => startup,
    terminated: () => terminated,
    connections: () => connections,
    open: () => sockets.size,
    close: async () => {
      for (const s of sockets) s.destroy();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    },
  };
}

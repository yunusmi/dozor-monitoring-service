// Test-only SMTP server in a thread of its own: it answers while the loop of the client is busy, as a real server does. A server in
// the same thread can never answer before the client has finished its turn, which hides races between a write and its answer.
import { Worker } from 'node:worker_threads';
import type { TlsMaterial } from './tls-material.ts';

export type ThreadedMode = 'plain' | 'tls' | 'starttls';

export interface Threaded {
  readonly port: number;
  /** Complete messages the server answered with 250, as it counted them. */
  readonly accepted: () => Promise<number>;
  readonly close: () => Promise<void>;
}

// Plain JavaScript: the worker has no TypeScript loader.
const SOURCE = `
const { parentPort, workerData } = require('node:worker_threads');
const net = require('node:net');
const tls = require('node:tls');
const { mode, key, cert } = workerData;
let accepted = 0;
const serve = (first) => {
  let body = false;
  let text = '';
  const attach = (socket, offered) => {
    socket.on('error', () => undefined);
    socket.setNoDelay(true);
    socket.on('data', (chunk) => {
      text += chunk.toString('latin1');
      for (;;) {
        const mark = body ? '\\r\\n.\\r\\n' : '\\r\\n';
        const end = text.indexOf(mark);
        if (end === -1) return;
        const line = text.slice(0, end);
        text = text.slice(end + mark.length);
        if (body) { body = false; accepted++; socket.write('250 queued\\r\\n'); }
        else if (line.startsWith('EHLO')) socket.write(offered ? '250-x\\r\\n250 STARTTLS\\r\\n' : '250 x\\r\\n');
        else if (line === 'STARTTLS') {
          socket.removeAllListeners('data');
          socket.write('220 go\\r\\n');
          attach(new tls.TLSSocket(socket, { isServer: true, key, cert }), false);
          return;
        }
        else if (line === 'DATA') { body = true; socket.write('354 go\\r\\n'); }
        else if (line === 'QUIT') socket.end('221 bye\\r\\n');
        else socket.write('250 ok\\r\\n');
      }
    });
  };
  attach(first, mode === 'starttls');
  first.write('220 fake.test\\r\\n');
};
const server = mode === 'tls' ? tls.createServer({ key, cert }, serve) : net.createServer(serve);
server.on('tlsClientError', () => undefined);
server.listen(0, '127.0.0.1', () => parentPort.postMessage(server.address().port));
parentPort.on('message', () => parentPort.postMessage(accepted));
`;

export async function startThreaded(mode: ThreadedMode, material: TlsMaterial): Promise<Threaded> {
  const worker = new Worker(SOURCE, { eval: true, workerData: { mode, key: material.key, cert: material.cert } });
  const next = (): Promise<number> =>
    new Promise((resolve, reject) => {
      worker.once('message', (value: unknown) => resolve(Number(value)));
      worker.once('error', reject);
    });
  const port = await next();
  return {
    port,
    accepted: () => {
      const answer = next();
      worker.postMessage('accepted');
      return answer;
    },
    close: async () => {
      await worker.terminate();
    },
  };
}

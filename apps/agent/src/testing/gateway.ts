// Test code only: a fake agent gateway on loopback inside the test process (TLS with a throwaway authority made in memory).
import { createServer, type Server } from 'node:https';
import type { AddressInfo } from 'node:net';
import { WebSocketServer, type WebSocket } from 'ws';
import { testPki } from '../../../../packages/checkers/src/data-shared/testing/pki.ts';

export interface Received {
  readonly authorization: string | undefined;
  readonly path: string | undefined;
  readonly socket: WebSocket;
  readonly messages: unknown[];
  closed: boolean;
}

export interface FakeGateway {
  readonly url: string;
  readonly ca: string;
  readonly otherCa: string;
  readonly connections: Received[];
  /** Answers pings itself (true) or only when told to (false). */
  autoPong: boolean;
  /** Status the next upgrades are refused with; null: accepted. */
  refuseWith: number | null;
  last(): Received;
  waitFor(predicate: () => boolean, ms?: number): Promise<void>;
  close(): Promise<void>;
}

export async function startGateway(): Promise<FakeGateway> {
  const pki = testPki();
  const server: Server = createServer({ cert: pki.server.certPem, key: pki.server.keyPem });
  const gateway: FakeGateway = {
    url: '',
    ca: pki.ca,
    otherCa: pki.otherCa,
    connections: [],
    autoPong: true,
    refuseWith: null,
    last() {
      const last = gateway.connections.at(-1);
      if (last === undefined) throw new Error('no connection yet');
      return last;
    },
    async waitFor(predicate, ms = 5000) {
      const started = Date.now();
      while (!predicate()) {
        if (Date.now() - started > ms) throw new Error('timed out waiting');
        await new Promise((r) => setTimeout(r, 10));
      }
    },
    close: () =>
      new Promise<void>((resolve) => {
        for (const c of gateway.connections) c.socket.terminate();
        wss.close();
        server.close(() => resolve());
        server.closeAllConnections();
      }),
  };
  const wss = new WebSocketServer({
    server,
    autoPong: false,
    verifyClient: (_info, callback) => (gateway.refuseWith === null ? callback(true) : callback(false, gateway.refuseWith)),
  });
  wss.on('connection', (socket, request) => {
    const received: Received = { authorization: request.headers.authorization, path: request.url, socket, messages: [], closed: false };
    gateway.connections.push(received);
    socket.on('message', (data: Buffer) => received.messages.push(JSON.parse(data.toString('utf8'))));
    socket.on('ping', (data) => {
      if (gateway.autoPong) socket.pong(data);
    });
    socket.on('close', () => (received.closed = true));
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address() as AddressInfo;
  (gateway as { url: string }).url = `wss://127.0.0.1:${port}/agent`;
  return gateway;
}

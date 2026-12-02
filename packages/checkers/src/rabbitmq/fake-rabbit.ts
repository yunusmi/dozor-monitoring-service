// A tiny fake RabbitMQ Management API on 127.0.0.1 for tests (HTTP or HTTPS).
import { createServer as createHttp, type IncomingHttpHeaders, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import { createServer as createHttps } from 'node:https';
import type { Socket } from 'node:net';
import { testPki } from '../data-shared/testing/pki.ts';

export interface FakeQueue {
  readonly name: unknown;
  readonly messages_ready?: unknown;
  readonly consumers?: unknown;
}

export interface FakeRabbitOptions {
  readonly tls?: boolean;
  readonly user?: string;
  readonly password?: string;
  readonly alarmsStatus?: number;
  readonly queuesStatus?: number;
  readonly queues?: readonly FakeQueue[];
  // Mimics the paginated answer of the management plugin.
  readonly paginated?: boolean;
  // Reported as filtered_count regardless of the items.
  readonly filteredCount?: number;
  readonly queuesBody?: string;
  readonly queuesRedirectTo?: string;
  readonly hangOn?: 'alarms' | 'queues';
  readonly padBytes?: number;
  // Answers with Content-Length; chunked otherwise.
  readonly declareLength?: boolean;
}

export interface FakeRequest {
  readonly method: string;
  readonly url: string;
  readonly authorization: string | undefined;
  readonly headers: IncomingHttpHeaders;
}

export interface FakeRabbit {
  readonly port: number;
  readonly requests: FakeRequest[];
  readonly open: () => number;
  setQueues(queues: readonly FakeQueue[]): void;
  close(): Promise<void>;
}

export async function startFakeRabbit(options: FakeRabbitOptions = {}): Promise<FakeRabbit> {
  const requests: FakeRequest[] = [];
  const sockets = new Set<Socket>();
  let queues: readonly FakeQueue[] = options.queues ?? [];

  const handler = (req: IncomingMessage, res: ServerResponse): void => {
    const url = req.url ?? '';
    requests.push({ method: req.method ?? '', url, authorization: req.headers.authorization, headers: req.headers });
    if (options.user !== undefined) {
      const expected = `Basic ${Buffer.from(`${options.user}:${options.password ?? ''}`).toString('base64')}`;
      if (req.headers.authorization !== expected) {
        res.writeHead(401, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ error: 'not_authorised', reason: `Login failed for ${req.headers.authorization ?? ''}` }));
        return;
      }
    }
    const send = (status: number, body: string): void => {
      res.writeHead(status, { 'content-type': 'application/json', ...(options.declareLength === true ? { 'content-length': Buffer.byteLength(body) } : {}) });
      // without a declared length: two writes, so that node answers chunked
      if (options.declareLength !== true) res.write(body.slice(0, 1));
      res.end(options.declareLength === true ? body : body.slice(1));
    };
    const path = url.slice(Math.max(0, url.indexOf('/api/')));
    if (path.startsWith('/api/health/checks/alarms')) {
      if (options.hangOn === 'alarms') return;
      const status = options.alarmsStatus ?? 200;
      send(status, JSON.stringify(status === 200 ? { status: 'ok' } : { status: 'failed', reason: 'memory alarm on node rabbit@secret-host' }));
    } else if (path.startsWith('/api/queues/')) {
      if (options.hangOn === 'queues') return;
      if (options.queuesRedirectTo !== undefined) {
        res.writeHead(302, { location: options.queuesRedirectTo });
        res.end();
        return;
      }
      if (options.queuesStatus !== undefined) {
        send(options.queuesStatus, JSON.stringify({ error: 'Object Not Found', reason: 'Not Found' }));
        return;
      }
      if (options.queuesBody !== undefined) {
        send(200, options.queuesBody);
        return;
      }
      const pad = options.padBytes !== undefined ? 'x'.repeat(options.padBytes) : '';
      const items = queues.map((q) => ({ ...q, pad }));
      send(
        200,
        JSON.stringify(
          options.paginated === false
            ? items
            : { items, page: 1, page_count: 1, page_size: items.length, total_count: items.length, filtered_count: options.filteredCount ?? items.length },
        ),
      );
    } else {
      send(404, '{}');
    }
  };

  const server: Server = options.tls === true ? createHttps({ cert: testPki().server.certPem, key: testPki().server.keyPem }, handler) : createHttp(handler);
  server.on('connection', (socket: Socket) => {
    sockets.add(socket);
    socket.on('close', () => sockets.delete(socket));
  });
  server.on('secureConnection', (socket: Socket) => {
    sockets.add(socket);
    socket.on('close', () => sockets.delete(socket));
  });
  server.on('tlsClientError', () => undefined);
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const address = server.address();
  if (address === null || typeof address === 'string') throw new Error('fake rabbit: no port');
  return {
    port: address.port,
    requests,
    open: () => sockets.size,
    setQueues: (next) => {
      queues = next;
    },
    close: async () => {
      for (const s of sockets) s.destroy();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    },
  };
}

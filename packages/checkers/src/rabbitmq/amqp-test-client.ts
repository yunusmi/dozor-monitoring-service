// Test code for the integration test only: just enough AMQP 0-9-1 to declare, fill and delete queues as the slot user (which has no
// management tag). amqplib is not a dependency of this package. The checker itself never speaks AMQP.
import { connect, type Socket } from 'node:net';

const u16 = (value: number): Buffer => Buffer.from([value >> 8, value & 0xff]);
const u32 = (value: number): Buffer => Buffer.from([(value >>> 24) & 0xff, (value >>> 16) & 0xff, (value >>> 8) & 0xff, value & 0xff]);
const short = (text: string): Buffer => Buffer.concat([Buffer.from([Buffer.byteLength(text)]), Buffer.from(text)]);
const long = (text: string): Buffer => Buffer.concat([u32(Buffer.byteLength(text)), Buffer.from(text)]);
const frame = (type: number, channel: number, payload: Buffer): Buffer =>
  Buffer.concat([Buffer.from([type]), u16(channel), u32(payload.length), payload, Buffer.from([0xce])]);
const method = (channel: number, cls: number, id: number, ...args: readonly Buffer[]): Buffer => frame(1, channel, Buffer.concat([u16(cls), u16(id), ...args]));

export interface AmqpTestClient {
  declare(queue: string): Promise<void>;
  publish(queue: string, body: string): void;
  remove(queue: string): Promise<void>;
  close(): Promise<void>;
}

export async function amqpTestClient(url: URL): Promise<AmqpTestClient> {
  const socket: Socket = connect({ host: url.hostname, port: Number(url.port) });
  let pending = Buffer.alloc(0);
  const waiting: { cls: number; id: number; resolve: (args: Buffer) => void; reject: (error: Error) => void }[] = [];
  const fail = (text: string): void => {
    for (const waiter of waiting.splice(0)) waiter.reject(new Error(text));
  };
  socket.on('error', () => fail('amqp: connection error'));
  socket.on('close', () => fail('amqp: connection closed'));
  socket.on('data', (chunk) => {
    pending = Buffer.concat([pending, chunk]);
    while (pending.length >= 8) {
      const size = pending.readUInt32BE(3);
      if (pending.length < size + 8) return;
      const type = pending[0];
      const payload = Buffer.from(pending.subarray(7, 7 + size));
      pending = pending.subarray(size + 8);
      if (type !== 1) continue;
      const cls = payload.readUInt16BE(0);
      const id = payload.readUInt16BE(2);
      const next = waiting.shift();
      if (next === undefined) continue;
      if (next.cls === cls && next.id === id) next.resolve(payload.subarray(4));
      else next.reject(new Error(`amqp: unexpected method ${cls}.${id}`));
    }
  });
  const call = (bytes: Buffer, cls: number, id: number): Promise<Buffer> =>
    new Promise((resolve, reject) => {
      waiting.push({ cls, id, resolve, reject });
      socket.write(bytes);
    });
  const user = decodeURIComponent(url.username);
  const password = decodeURIComponent(url.password);
  const vhost = decodeURIComponent(url.pathname.slice(1));
  await call(Buffer.from([0x41, 0x4d, 0x51, 0x50, 0, 0, 9, 1]), 10, 10);
  const tune = await call(method(0, 10, 11, u32(0), short('PLAIN'), long(`\0${user}\0${password}`), short('en_US')), 10, 30);
  socket.write(method(0, 10, 31, tune.subarray(0, 6), u16(0)));
  await call(method(0, 10, 40, short(vhost), short(''), Buffer.from([0])), 10, 41);
  await call(method(1, 20, 10, short('')), 20, 11);
  return {
    declare: async (queue) => {
      // durable, not exclusive, not auto-delete
      await call(method(1, 50, 10, u16(0), short(queue), Buffer.from([2]), u32(0)), 50, 11);
    },
    publish: (queue, body) => {
      const bytes = Buffer.from(body);
      socket.write(Buffer.concat([method(1, 60, 40, u16(0), short(''), short(queue), Buffer.from([0])), frame(2, 1, Buffer.concat([u16(60), u16(0), u32(0), u32(bytes.length), u16(0)])), frame(3, 1, bytes)]));
    },
    remove: async (queue) => {
      await call(method(1, 50, 40, u16(0), short(queue), Buffer.from([0])), 50, 41);
    },
    close: async () => {
      await call(method(0, 10, 50, u16(200), short(''), u16(0), u16(0)), 10, 51);
      socket.destroy();
    },
  };
}

// Test code, entry point of a child process: `pause-child.ts <health|queues> <shape> <bytes>`. Sends one answer made of the strings
// V8 handles worst and prints the code of the check and the longest pause of the event loop. A process of its own per answer,
// because strings of one answer stay in the table of V8 and make the next one slower.
import { createServer } from 'node:net';
import { httpResponse, integerLike } from '../data-shared/testing/hostile-cases.ts';
import { RABBIT_OPTIONS } from '../data-shared/testing/options.ts';
import { runRabbit } from './index.ts';

const [, , request = '', shape = '', size = ''] = process.argv;
const bytes = Number(size);

function body(): string {
  switch (shape) {
    case 'strings':
      return `[${integerLike(bytes)}]`;
    case 'strings in items':
      return `{"filtered_count":0,"items":[${integerLike(bytes)}]}`;
    case 'names':
      return `{"filtered_count":1,"items":[${integerLike(bytes, '}', '{"name":')}]}`;
    case 'keys':
      return `{${integerLike(bytes, ':0')}}`;
    case 'objects':
      return `[${integerLike(bytes, ':0}', '{')}]`;
    case 'depth':
      return '['.repeat(bytes / 2) + ']'.repeat(bytes / 2);
    default:
      return `[${'1,'.repeat(bytes / 2)}1]`;
  }
}

const bad = Buffer.from(httpResponse(body()));
const good = httpResponse('{"status":"ok"}');
let connections = 0;
const server = createServer((socket) => {
  connections += 1;
  const answer = request === 'health' || connections > 1 ? bad : good;
  socket.on('error', () => undefined);
  socket.once('data', () => socket.end(answer));
});
await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
const address = server.address();
if (address === null || typeof address === 'string') throw new Error('no port');

let pause = 0;
let last = performance.now();
const tick = setInterval(() => {
  const now = performance.now();
  pause = Math.max(pause, now - last);
  last = now;
}, 2);
await new Promise((resolve) => setTimeout(resolve, 50));
pause = 0;
const result = await runRabbit(
  { mgmt_url: `http://127.0.0.1:${address.port}`, auth: { secret: 'mq' }, vhost: '/' },
  { auth: { username: 'monitor', password: 'pause-test-value' } },
  {
    ...RABBIT_OPTIONS,
    // the largest limits the checker allows
    limits: { maxQueues: 499, maxResponseBytes: 2 * 1024 * 1024, maxStateGapMs: 60_000 },
    clock: { now: () => Date.now() },
    dial: () => Promise.resolve({ ok: true, address: '127.0.0.1' }),
    timeoutMs: 20_000,
  },
);
await new Promise((resolve) => setTimeout(resolve, 20));
clearInterval(tick);
server.close();
process.stdout.write(`${result.error?.code ?? 'ok'} ${Math.round(pause)}\n`);

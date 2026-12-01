// Test code, entry point of a child process. A rabbitmq config has no CA, so https is verified against the roots of the process;
// a process takes additional roots only at its start (NODE_EXTRA_CA_CERTS).
import { RABBIT_OPTIONS } from '../data-shared/testing/options.ts';
import { runRabbit } from './index.ts';

const [, , port = '', host = ''] = process.argv;
const result = await runRabbit(
  { mgmt_url: `https://${host}:${port}`, auth: { secret: 'mq' }, vhost: '/' },
  { auth: { username: 'monitor', password: 'https-test-value' } },
  { ...RABBIT_OPTIONS, clock: { now: () => Date.now() }, dial: () => Promise.resolve({ ok: true, address: '127.0.0.1' }), timeoutMs: 10_000 },
);
process.stdout.write(`${result.error?.code ?? 'ok'} ${result.payload?.queues_matched ?? '-'}\n`);

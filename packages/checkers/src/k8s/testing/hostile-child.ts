// Test code only, run by hostile.test.ts in a process of its own: changed and hostile API answers against runK8s.
import { Monitor } from '../../node/shared/testing/monitor.ts';
import { corrupt, http, loopback, random } from '../../node/shared/testing/server.ts';
import { testCertificate } from '../../node/shared/testing/x509.ts';
import { runK8s } from '../k8s.ts';
import { K8S_SAMPLE, PODS, SERVER_NOW, TOKEN, api, deployment, list, pod } from './api.ts';

const monitor = new Monitor();
const seed = Number(process.env.SEED ?? '1');
const pick = random(seed);
const certificate = testCertificate({ dns: ['k8s.test'] });

let body: Buffer = Buffer.alloc(0);
let whole: Buffer | null = null;
const server = await api(certificate, ({ path }) => {
  if (path !== PODS) return list('DeploymentList', [deployment('api', 1, 1)]);
  return whole ?? http(200, body, { Date: new Date(SERVER_NOW).toUTCString() });
});
const check = (timeoutMs: number) =>
  runK8s(K8S_SAMPLE, {
    timeoutMs,
    approve: loopback().approve,
    access: { apiUrl: `https://k8s.test:${server.port}`, token: TOKEN, ca: certificate.cert },
    nowMs: SERVER_NOW,
    previous: null,
    rules: { minReadyPct: 100, restartScope: 'pod', withoutDeployments: 'pods', scaledToZero: 'ok', onDenied: 'fail' },
  });

const good = Buffer.from(JSON.stringify(list('PodList', [pod('a', { init: [1], restarts: [2, 3] }), pod('b', { waiting: 'CrashLoopBackOff' })])));
body = good;
if ((await monitor.run('unchanged', () => check(5000))).conditions.length !== 3) monitor.note('the unchanged answer is not read');

// ---- seeded ----
for (let i = 0; i < 600; i += 1) {
  body = corrupt(good, pick);
  const result = await monitor.run(`seed ${seed} case ${i}`, () => check(2000));
  if (JSON.stringify(result).includes(TOKEN)) monitor.note(`case ${i}: token in the result`);
}

// ---- seeded: valid JSON with one value of another type ----
const odd: readonly unknown[] = [null, true, 0, -1, 1.5, 1e308, '', 'x', 'CrashLoopBackOff', [], [null], {}, { __proto__: 1 }, '9'.repeat(5000)];
function replaceOne(value: unknown, target: { left: number }): unknown {
  target.left -= 1;
  if (target.left === 0) return odd[pick(odd.length)];
  if (Array.isArray(value)) return (value as readonly unknown[]).map((v) => replaceOne(v, target));
  if (typeof value === 'object' && value !== null) return Object.fromEntries(Object.entries(value).map(([k, v]) => [k, replaceOne(v, target)]));
  return value;
}
for (let i = 0; i < 400; i += 1) {
  body = Buffer.from(JSON.stringify(replaceOne(JSON.parse(good.toString()), { left: 1 + pick(90) })) ?? 'null');
  await monitor.run(`seed ${seed} value ${i}`, () => check(2000));
}

// ---- large ----
const large: readonly (readonly [string, Buffer])[] = [
  ['nested arrays', Buffer.alloc(8 * 1024 * 1024, '[')],
  ['empty arrays', Buffer.from(`[${'[],'.repeat(2_700_000)}[]]`)],
  ['nested keys', Buffer.from('{"a":'.repeat(1_500_000))],
  ['an open string', Buffer.alloc(8 * 1024 * 1024, '"a')],
  ['escapes', Buffer.concat([Buffer.from('"'), Buffer.alloc(8 * 1024 * 1024 - 2, '\\'), Buffer.from('"')])],
  ['one huge key', Buffer.from(`{"${'k'.repeat(8_000_000)}":1}`)],
  ['many keys', Buffer.from(`{${Array.from({ length: 400_000 }, (_v, i) => `"k${i}":1`).join(',')}}`)],
];
for (const [name, bytes] of large) {
  body = bytes;
  await monitor.run(name, () => check(8000));
}
whole = Buffer.concat([Buffer.from('HTTP/1.1 200 OK\r\nTransfer-Encoding: chunked\r\n\r\n'), Buffer.from('1\r\n[\r\n'.repeat(400_000))]);
await monitor.run('one-byte chunks', () => check(15_000));
whole = Buffer.concat([Buffer.from('HTTP/1.1 200 OK\r\nconstructor: x\r\n__proto__: y\r\nConnection: close\r\n\r\n'), good]);
if ((await monitor.run('headers of the prototype', () => check(5000))).error !== null) monitor.note('headers of the prototype are refused');
await server.close();
monitor.report();

import { CONFIGS } from '@dozor/contracts/checks';
import { JsonPayload } from '@dozor/contracts/common';
import { afterEach, describe, expect, it } from 'vitest';
import { clientSockets, http, loopback } from '../node/shared/testing/server.ts';
import { testCertificate } from '../node/shared/testing/x509.ts';
import { LIMITS, parseJson } from './json.ts';
import type { K8sOptions, K8sRules } from './k8s.ts';
import { MAX_PAGES, MAX_PAGE_BYTES, PAGE_SIZE, k8sAccessProblem, k8sConfigProblem, runK8s } from './k8s.ts';
import type { Answer, Api, PodOptions } from './testing/api.ts';
import { DEPLOYMENTS, K8S_SAMPLE, PODS, SERVER_NOW, TOKEN, answers, api, deployment, list, pod } from './testing/api.ts';

const certificate = testCertificate({ dns: ['k8s.test'] });
const started: Api[] = [];
afterEach(async () => {
  for (const server of started.splice(0)) await server.close();
});
async function serve(answer: Answer): Promise<Api> {
  const server = await api(certificate, answer);
  started.push(server);
  return server;
}

const rules: K8sRules = { minReadyPct: 100, restartScope: 'pod', withoutDeployments: 'pods', scaledToZero: 'ok', onDenied: 'fail' };
const options = (port: number, extra: Partial<K8sOptions> = {}): K8sOptions => ({
  timeoutMs: 5000,
  approve: loopback().approve,
  access: { apiUrl: `https://k8s.test:${port}`, token: TOKEN, ca: certificate.cert },
  nowMs: SERVER_NOW,
  previous: null,
  rules,
  ...extra,
});
const run = async (answer: Answer, extra: Partial<K8sOptions> = {}, config: unknown = K8S_SAMPLE) => {
  const server = await serve(answer);
  return { server, result: await runK8s(config, options(server.port, extra)) };
};
const levels = (result: Awaited<ReturnType<typeof runK8s>>) => Object.fromEntries(result.conditions.map((c) => [c.name, c.reason ?? c.level]));
const twoReady = [pod('api-1'), pod('api-2')];

describe('config and options', () => {
  it('the sample of the contract is a valid config in both directions', () => {
    expect(CONFIGS.k8s('req').safeParse(K8S_SAMPLE).success).toBe(true);
    expect(k8sConfigProblem(K8S_SAMPLE)).toBeNull();
    for (const selector of ['a=b,c!=d', 'env in (a, b)', '!x', 'app.kubernetes.io/part-of=padel']) expect(k8sConfigProblem({ ...K8S_SAMPLE, selector })).toBeNull();
  });

  it.each([
    ['namespace', { namespace: undefined }],
    ['namespace', { namespace: '.' }],
    ['namespace', { namespace: '..' }],
    ['namespace', { namespace: 'a/b' }],
    ['namespace', { namespace: 'a%2fb' }],
    ['namespace', { namespace: 'Prod' }],
    ['namespace', { namespace: '-a' }],
    ['selector', { selector: undefined }],
    ['selector', { selector: 'a=b&limit=1\r\nX: y' }],
    ['selector', { selector: 'имя=1' }],
    ['max_restarts_10m', { max_restarts_10m: undefined }],
    ['max_restarts_10m', { max_restarts_10m: -1 }],
  ])('%s: refused when it is saved and when it runs, nothing is sent', async (field, change) => {
    const bad = { ...K8S_SAMPLE, ...change };
    expect(k8sConfigProblem(bad)).toMatchObject({ code: 'config_invalid', params: { field } });
    const { result, sockets } = await clientSockets(() => runK8s(bad, options(1)));
    expect(result).toMatchObject({ outcome: 'no_data', error: { code: 'config_invalid', params: { field } } });
    expect(sockets).toEqual([]);
  });

  const access = { apiUrl: 'https://k8s.test', token: TOKEN, ca: certificate.cert };
  it.each([
    ['options_invalid', { apiUrl: 'x' }],
    ['options_invalid', { apiUrl: undefined }],
    ['options_invalid', { apiUrl: 'https://user:pw@k8s.test' }],
    ['options_invalid', { apiUrl: 'https://k8s.test/?a=b' }],
    ['plaintext_refused', { apiUrl: 'http://k8s.test' }],
    ['secret_missing', { token: '' }],
    ['secret_missing', { token: undefined }],
    ['options_invalid', { token: 'a\n' }],
    ['options_invalid', { token: 'a b' }],
    ['options_invalid', { token: 'ключ' }],
    ['options_invalid', { token: 'a'.repeat(16_385) }],
    ['options_invalid', { ca: undefined }],
    ['options_invalid', { ca: 'x' }],
    ['options_invalid', { ca: '-----BEGIN CERTIFICATE-----\nAAAA\n-----END CERTIFICATE-----' }],
  ])('%s: the same when the access is saved and when it is used, nothing is sent', async (code, change) => {
    const bad = { ...access, ...change };
    expect(k8sAccessProblem(bad)?.code).toBe(code);
    expect(k8sAccessProblem(access)).toBeNull();
    const broken = options(1, { access: bad as unknown as K8sOptions['access'] });
    const { result, sockets } = await clientSockets(() => runK8s(K8S_SAMPLE, broken));
    expect(result).toMatchObject({ outcome: 'no_data', error: { code } });
    expect(sockets).toEqual([]);
  });

  it.each(['minReadyPct', 'restartScope', 'withoutDeployments', 'scaledToZero', 'onDenied'])('rule %s has no default', async (field) => {
    const broken = options(1, { rules: { ...rules, [field]: undefined } });
    expect(await runK8s(K8S_SAMPLE, broken)).toMatchObject({ outcome: 'no_data', error: { code: 'options_invalid', params: { field } } });
  });
  it.each([
    ['minReadyPct', { rules: { ...rules, minReadyPct: 0 } }],
    ['minReadyPct', { rules: { ...rules, minReadyPct: 101 } }],
    ['nowMs', { nowMs: NaN }],
    ['timeoutMs', { timeoutMs: 1.5 }],
    ['rules', { rules: undefined }],
    ['access', { access: undefined }],
  ])('%s out of bounds', async (field, change) => {
    const broken = { ...options(1), ...change } as unknown as K8sOptions;
    expect((await runK8s(K8S_SAMPLE, broken)).error).toMatchObject({ code: 'options_invalid', params: { field } });
  });
});

describe('requests', () => {
  it('two lists are read with GET, the token goes into the header only', async () => {
    const { server, result } = await run(answers(twoReady, [deployment('api', 2, 2)]));
    expect(result).toMatchObject({ outcome: 'ok', error: null });
    expect(server.asked.map((a) => [a.path, a.query.get('labelSelector'), a.query.get('limit')])).toEqual([
      [PODS, 'app=api', '100'],
      [DEPLOYMENTS, 'app=api', '100'],
    ]);
    for (const { head } of server.asked) {
      expect(head).toMatch(/^GET /);
      expect(head).toContain(`\r\nauthorization: Bearer ${TOKEN}`);
      expect(head.split('\r\n')[0]).not.toContain(TOKEN);
    }
    expect(JSON.stringify(result)).not.toContain(TOKEN);
    expect(JSON.stringify(result)).not.toMatch(/k8s\.test|127\.0\.0\.1|text of the server/);
  });

  it('a path prefix of the API server is kept', async () => {
    const server = await serve(({ path }) => (path === `/k8s/c1${PODS}` ? list('PodList', []) : list('DeploymentList', [])));
    await runK8s(K8S_SAMPLE, options(server.port, { access: { apiUrl: `https://k8s.test:${server.port}/k8s/c1/`, token: TOKEN, ca: certificate.cert } }));
    expect(server.asked.map((a) => a.path)).toEqual([`/k8s/c1${PODS}`, `/k8s/c1${DEPLOYMENTS}`]);
  });

  it.each([
    ['another CA', testCertificate({ dns: ['k8s.test'] }).cert],
    ['the built-in roots', null],
  ])('%s does not know the server: the token is not sent', async (_name, ca) => {
    const server = await serve(answers(twoReady, []));
    const result = await runK8s(K8S_SAMPLE, options(server.port, { access: { apiUrl: `https://k8s.test:${server.port}`, token: TOKEN, ca } }));
    expect(result).toMatchObject({ outcome: 'fail', error: { code: 'tls_verify_failed' } });
    expect(server.asked).toEqual([]);
  });

  it('a certificate of another name: the token is not sent', async () => {
    const server = await serve(answers(twoReady, []));
    const result = await runK8s(K8S_SAMPLE, options(server.port, { access: { apiUrl: `https://other.test:${server.port}`, token: TOKEN, ca: certificate.cert } }));
    expect(result.error?.code).toBe('tls_verify_failed');
    expect(server.asked).toEqual([]);
  });

  it('every connection is approved, a redirect is refused and not followed', async () => {
    const hook = loopback();
    const { server, result } = await run(() => http(307, '', { Location: 'https://169.254.169.254/' }), { approve: hook.approve });
    expect(result).toMatchObject({ outcome: 'fail', error: { code: 'redirect_refused', params: { status: 307 } } });
    expect(hook.asked).toEqual([{ host: 'k8s.test', port: server.port }]);
  });
});

describe('ready replicas', () => {
  const ready = async (deployments: readonly unknown[], change: Partial<K8sRules> = {}, pods: readonly unknown[] = twoReady) =>
    (await run(answers(pods, deployments), { rules: { ...rules, ...change } })).result.conditions.find((c) => c.name === 'ready_replicas');

  it.each([
    [100, 10, 10, 'ok'],
    [100, 10, 9, 'failed'],
    [90, 10, 9, 'ok'],
    [91, 10, 9, 'failed'],
    [67, 3, 2, 'failed'],
    [66, 3, 2, 'ok'],
    [1, 1000, 9, 'failed'],
    [1, 1000, 10, 'ok'],
  ])('at least %i %% of %i, ready %i: %s', async (minReadyPct, desired, n, level) => {
    expect((await ready([deployment('api', desired, n)], { minReadyPct }))?.level).toBe(level);
  });

  it('a missing readyReplicas is zero, as the API server writes it', async () => {
    expect(await ready([deployment('api', 1, undefined)])).toMatchObject({ level: 'failed', reason: 'not_ready', params: { ready: 0, desired: 1, failing: 1 } });
  });
  it('every deployment counts for itself', async () => {
    expect(await ready([deployment('big', 1000, 1000), deployment('small', 1, 0)], { minReadyPct: 90 })).toMatchObject({ level: 'failed', params: { failing: 1 } });
  });
  it('more ready pods than wanted are not credit for others', async () => {
    expect(await ready([deployment('a', 1, 3)])).toMatchObject({ level: 'ok', params: { ready: 1, desired: 1 } });
  });
  it('scaled to zero is what the caller says', async () => {
    expect(await ready([deployment('a', 0, 0)], { scaledToZero: 'ok' })).toMatchObject({ level: 'ok' });
    expect(await ready([deployment('a', 0, 0)], { scaledToZero: 'no_data' })).toMatchObject({ level: 'no_data', reason: 'scaled_to_zero' });
    expect(await ready([deployment('a', 0, 0), deployment('b', 1, 0)])).toMatchObject({ level: 'failed' });
  });
  it('pods without a deployment are what the caller says', async () => {
    expect(await ready([], {}, [pod('a'), pod('b')])).toMatchObject({ level: 'ok', params: { ready: 2, desired: 2 } });
    expect(await ready([], {}, [pod('a'), pod('b', { ready: 'False' })])).toMatchObject({ level: 'failed', params: { ready: 1, desired: 2 } });
    expect(await ready([], { withoutDeployments: 'no_data' }, [pod('a')])).toMatchObject({ level: 'no_data', reason: 'no_deployments' });
  });
  const notReady: readonly (readonly [string, PodOptions])[] = [
    ['an unknown state of the node', { ready: 'Unknown' }],
    ['no conditions', { ready: null }],
    ['waiting to be scheduled', { phase: 'Pending', ready: 'False', noStatuses: true }],
    ['failed', { phase: 'Failed', ready: 'False' }],
  ];
  it.each(notReady)('a pod is not ready: %s', async (_name, o) => expect(await ready([], {}, [pod('a'), pod('b', o)])).toMatchObject({ level: 'failed' }));
  it('finished and deleted pods are not expected to be ready', async () => {
    const done = pod('job', { phase: 'Succeeded', ready: 'False' });
    const gone = pod('old', { deleted: true, ready: 'False', waiting: 'CrashLoopBackOff' });
    const { result } = await run(answers([pod('a'), done, gone], []));
    expect(result).toMatchObject({ outcome: 'ok', payload: { pods: { total: 1, ready: 1 } } });
  });
});

describe('restarts and CrashLoopBackOff', () => {
  const twice = async (before: readonly unknown[], after: readonly unknown[], change: Partial<K8sRules> = {}) => {
    let pods = before;
    const server = await serve((r) => answers(pods, [deployment('api', 1, 1)])(r, undefined as never));
    const first = await runK8s(K8S_SAMPLE, options(server.port, { rules: { ...rules, ...change } }));
    pods = after;
    return runK8s(K8S_SAMPLE, options(server.port, { rules: { ...rules, ...change }, nowMs: SERVER_NOW + 30_000, previous: JSON.parse(JSON.stringify(first.state)) }));
  };
  // Running for a short time only: nothing can be concluded from the start time.
  const p = (name: string, restarts: number) => pod(name, { restarts: [restarts], runningForMs: 1000 });

  it('more than the limit fails, exactly the limit does not (K1)', async () => {
    expect(levels(await twice([p('a', 10)], [p('a', 14)]))).toMatchObject({ restarts: 'threshold' });
    const exact = await twice([p('a', 0)], [p('a', 3)]);
    expect(levels(exact)).toMatchObject({ restarts: 'ok' });
    expect(exact.outcome).toBe('ok');
  });
  it('per pod or in total is what the caller says', async () => {
    const before = [p('a', 0), p('b', 0)];
    const after = [p('a', 2), p('b', 2)];
    expect(levels(await twice(before, after, { restartScope: 'pod' }))).toMatchObject({ restarts: 'ok' });
    expect(levels(await twice(before, after, { restartScope: 'total' }))).toMatchObject({ restarts: 'threshold' });
  });
  it('an incomplete history is no data, not ok and not a failure', async () => {
    const { result } = await run(answers([p('a', 10)], [deployment('api', 1, 1)]));
    expect(result.outcome).toBe('no_data');
    expect(result.conditions.find((c) => c.name === 'restarts')).toMatchObject({ level: 'no_data', reason: 'history_incomplete', params: { at_least: 0, at_most: 10 } });
  });
  it('a container that runs for hours needs no history', async () => {
    const { result } = await run(answers([pod('a', { restarts: [50], runningForMs: 7_200_000 })], [deployment('api', 1, 1)]));
    expect(result.outcome).toBe('ok');
  });
  it('a state of another namespace, selector or cluster is not used', async () => {
    const server = await serve(({ path }) => (path.endsWith('pods') ? list('PodList', [p('a', 14)]) : list('DeploymentList', [])));
    const other = await runK8s({ ...K8S_SAMPLE, selector: 'app=other' }, options(server.port));
    const later = { nowMs: SERVER_NOW + 30_000, previous: other.state };
    expect(levels(await runK8s(K8S_SAMPLE, options(server.port, later)))).toMatchObject({ restarts: 'history_incomplete' });
    expect(levels(await runK8s({ ...K8S_SAMPLE, namespace: 'stage', selector: 'app=other' }, options(server.port, later)))).toMatchObject({ restarts: 'history_incomplete' });
  });
  it('restarts of init containers count', async () => {
    const result = await twice([pod('a', { init: [0], runningForMs: 1000 })], [pod('a', { init: [4], runningForMs: 1000 })]);
    expect(levels(result)).toMatchObject({ restarts: 'threshold' });
  });
  it('CrashLoopBackOff fails at once, in init containers too', async () => {
    const { result } = await run(answers([pod('ok'), pod('bad', { waiting: 'CrashLoopBackOff' })], [deployment('api', 2, 2)]));
    expect(result).toMatchObject({ outcome: 'fail', payload: { pods: { crash_loop: ['bad'] } } });
    expect(result.conditions.find((c) => c.name === 'crash_loop')).toMatchObject({ level: 'failed', reason: 'crash_loop', params: { pods: 1 } });
    const init = pod('bad', { init: [1], waiting: 'CrashLoopBackOff', restarts: [] });
    expect(levels((await run(answers([init], []))).result)).toMatchObject({ crash_loop: 'crash_loop' });
  });
  it.each(['ContainerCreating', 'ImagePullBackOff', 'crashloopbackoff'])('%s is not CrashLoopBackOff', async (waiting) => {
    expect(levels((await run(answers([pod('a', { waiting })], []))).result)).toMatchObject({ crash_loop: 'ok' });
  });
  it('a running pod without statuses is no data for both', async () => {
    const { result } = await run(answers([pod('a', { noStatuses: true })], [deployment('api', 1, 1)]));
    expect(levels(result)).toEqual({ ready_replicas: 'ok', restarts: 'statuses_missing', crash_loop: 'statuses_missing' });
  });
  it('OOMKilled is shown and does not decide', async () => {
    const { result } = await run(answers([pod('a', { oom: true })], [deployment('api', 1, 1)]));
    expect(result).toMatchObject({ outcome: 'ok', payload: { pods: { oom_killed: 1 } } });
  });
});

describe('missing and partial data', () => {
  it('nothing matches the selector: no data in every condition', async () => {
    for (const items of [[], null]) {
      const { result } = await run(({ path }) => list(path === PODS ? 'PodList' : 'DeploymentList', items));
      expect(result.outcome).toBe('no_data');
      expect(levels(result)).toEqual({ ready_replicas: 'nothing_selected', restarts: 'nothing_selected', crash_loop: 'nothing_selected' });
    }
  });

  it('deployments may not be read: pods are judged, readiness is not known', async () => {
    const { result } = await run(({ path }) => (path === PODS ? list('PodList', twoReady) : http(403, '{"message":"secret"}')));
    expect(result.outcome).toBe('no_data');
    expect(levels(result)).toEqual({ ready_replicas: 'forbidden', restarts: 'ok', crash_loop: 'ok' });
    expect(JSON.stringify(result)).not.toContain('secret');
  });
  it('deployments may not be read and a pod crashes: that is a failure', async () => {
    const { result } = await run(({ path }) => (path === PODS ? list('PodList', [pod('a', { waiting: 'CrashLoopBackOff' })]) : http(403, '')));
    expect(result.outcome).toBe('fail');
  });
  it('pods may not be read: readiness is judged, and the old state is kept', async () => {
    const ask = async (ready: number) => (await run(({ path }) => (path === PODS ? http(403, '') : list('DeploymentList', [deployment('api', 2, ready)])))).result;
    expect(await ask(2)).toMatchObject({ outcome: 'no_data', state: null });
    expect(levels(await ask(2))).toEqual({ ready_replicas: 'ok', restarts: 'forbidden', crash_loop: 'forbidden' });
    expect((await ask(1)).outcome).toBe('fail');
  });
  it('pods may not be read and no deployment matches: nothing is healthy', async () => {
    const { result } = await run(({ path }) => (path === PODS ? http(403, '') : list('DeploymentList', [])));
    expect(levels(result)).toEqual({ ready_replicas: 'forbidden', restarts: 'forbidden', crash_loop: 'forbidden' });
  });
  it('only finished pods and no permission for deployments: nothing is healthy', async () => {
    const { result } = await run(({ path }) => (path === PODS ? list('PodList', [pod('job', { phase: 'Succeeded' })]) : http(403, '')));
    expect(levels(result)).toEqual({ ready_replicas: 'forbidden', restarts: 'nothing_selected', crash_loop: 'nothing_selected' });
  });
  it('no pods and no permission for deployments: nothing is healthy', async () => {
    const { result } = await run(({ path }) => (path === PODS ? list('PodList', []) : http(403, '')));
    expect(levels(result)).toEqual({ ready_replicas: 'forbidden', restarts: 'nothing_selected', crash_loop: 'nothing_selected' });
  });
  it.each([
    [401, 'auth_failed'],
    [403, 'forbidden'],
  ])('%i to everything is what the caller says it is (Q-59)', async (status, code) => {
    for (const onDenied of ['fail', 'no_data'] as const) {
      expect((await run(() => http(status, ''), { rules: { ...rules, onDenied } })).result).toMatchObject({ outcome: onDenied, error: { code } });
    }
  });
  it.each([400, 404, 410, 429, 500, 503])('%i is a failure of the target', async (status) => {
    expect((await run(() => http(status, ''))).result).toMatchObject({ outcome: 'fail', error: { code: 'http_status', params: { status } } });
  });
});

describe('pages', () => {
  const page = (from: number, n: number) => Array.from({ length: n }, (_v, i) => pod(`p${from + i}`));
  const only = (answer: Answer): Answer => (r, s) => (r.path === PODS ? answer(r, s) : list('DeploymentList', [deployment('api', 1, 1)]));

  it('follows the continue token, with the same selector', async () => {
    const { server, result } = await run(
      only(({ query }) => (query.get('continue') === 'next&+/=' ? list('PodList', page(100, 50), '') : list('PodList', page(0, 100), 'next&+/='))),
    );
    expect(result.payload).toMatchObject({ pods: { total: 150 } });
    expect(server.asked.filter((a) => a.path === PODS).map((a) => [a.query.get('continue'), a.query.get('labelSelector')])).toEqual([
      [null, 'app=api'],
      ['next&+/=', 'app=api'],
    ]);
  });
  it('an expired token (410) starts the list once more', async () => {
    let n = 0;
    const { result } = await run(
      only(({ query }) => {
        n += 1;
        if (n === 2) return http(410, '');
        return query.get('continue') === null ? list('PodList', page(0, 100), 'c') : list('PodList', page(100, 1));
      }),
    );
    expect(result.payload).toMatchObject({ pods: { total: 101 } });
    expect(n).toBe(4);
  });
  it('a token that expires again and again ends, without data', async () => {
    let n = 0;
    const { result } = await run(
      only(({ query }) => {
        n += 1;
        return query.get('continue') === null ? list('PodList', page(0, 100), 'c') : http(410, '');
      }),
    );
    expect(levels(result)).toEqual({ ready_replicas: 'ok', restarts: 'list_expired', crash_loop: 'list_expired' });
    expect(n).toBe(4);
  });
  it('exactly the limit of pages is read, one more is too large: no data', async () => {
    const pages = (last: number): Answer =>
      only(({ query }) => {
        const n = Number(query.get('continue') ?? '0');
        return list('PodList', page(n * 10, 10), n + 1 < last ? String(n + 1) : undefined);
      });
    expect((await run(pages(MAX_PAGES))).result.payload).toMatchObject({ pods: { total: MAX_PAGES * 10 } });
    expect(levels((await run(pages(MAX_PAGES + 1))).result)).toMatchObject({ ready_replicas: 'ok', restarts: 'too_large', crash_loop: 'too_large' });
  });
  it.each([
    ['the same token again', only(() => list('PodList', [pod('a')], 'same'))],
    ['the same pod on two pages', only(({ query }) => list('PodList', [pod('a')], query.get('continue') === null ? 'c' : undefined))],
    ['more objects than asked for', only(() => list('PodList', page(0, PAGE_SIZE + 1)))],
    ['a token that is not text', only(() => ({ ...list('PodList', []), metadata: { continue: 1 } }))],
    ['a token of unbounded length', only(() => list('PodList', [], 'x'.repeat(4097)))],
  ])('%s is a bad answer', async (_name, answer) => {
    expect((await run(answer)).result).toMatchObject({ outcome: 'fail', error: { code: 'bad_response' } });
  });
});

describe('malformed answers', () => {
  const p = pod('a');
  const status = p.status as Record<string, unknown>;
  const container = (change: object) => ({ ...p, status: { ...status, containerStatuses: [{ name: 'c', restartCount: 0, ...change }] } });
  const podLists: readonly (readonly [string, unknown])[] = [
    ['not a list', []],
    ['null', null],
    ['another kind', list('ConfigMapList', [])],
    ['no metadata', { kind: 'PodList', items: [] }],
    ['items that are an object', list('PodList', {})],
    ['no items', { kind: 'PodList', metadata: {} }],
    ['a pod that is null', list('PodList', [null])],
    ['a pod without uid', list('PodList', [{ ...p, metadata: { name: 'a' } }])],
    ['a pod without a name', list('PodList', [{ ...p, metadata: { uid: 'a' } }])],
    ['a pod without a status', list('PodList', [{ metadata: p.metadata }])],
    ['an unknown phase', list('PodList', [{ ...p, status: { ...status, phase: 'Weird' } }])],
    ['a phase of the prototype', list('PodList', [{ ...p, status: { ...status, phase: 'constructor' } }])],
    ['conditions that are text', list('PodList', [{ ...p, status: { ...status, conditions: 'x' } }])],
    ['statuses that are text', list('PodList', [{ ...p, status: { ...status, containerStatuses: 'x' } }])],
    ['too many statuses', list('PodList', [pod('a', { restarts: Array.from({ length: 201 }, () => 0) })])],
    ['restarts as text', list('PodList', [container({ restartCount: '1' })])],
    ['negative restarts', list('PodList', [container({ restartCount: -1 })])],
    ['fractional restarts', list('PodList', [container({ restartCount: 1.5 })])],
    ['huge restarts', list('PodList', [container({ restartCount: 1e300 })])],
    ['a container without a name', list('PodList', [container({ name: undefined })])],
    ['a state that is text', list('PodList', [container({ state: 'x' })])],
  ];
  it.each(podLists)('pods: %s', async (_name, value) => {
    const { result } = await run(({ path }) => (path === PODS ? http(200, JSON.stringify(value)) : list('DeploymentList', [])));
    expect(result).toMatchObject({ outcome: 'fail', error: { code: 'bad_response' }, state: null });
  });
  it.each([
    ['replicas that are missing', deployment('a', undefined, 1)],
    ['replicas as text', deployment('a', '1', 1)],
    ['ready replicas that are NaN', deployment('a', 1, 'NaN')],
    ['negative replicas', deployment('a', -1, 0)],
    ['no status', { ...deployment('a', 1, 1), status: undefined }],
    ['no spec', { ...deployment('a', 1, 1), spec: null }],
  ])('deployments: %s', async (_name, value) => {
    expect((await run(answers(twoReady, [value]))).result.error?.code).toBe('bad_response');
  });
  it.each([
    ['cut JSON', '{"kind":"PodList","items":['],
    ['HTML', '<html>'],
    ['empty', ''],
    ['invalid UTF-8', Buffer.from([0x22, 0xff, 0x22])],
  ])('%s', async (_name, body) => {
    expect((await run(({ path }) => (path === PODS ? http(200, body) : list('DeploymentList', [])))).result.error?.code).toBe('bad_response');
  });
  it('a body over the limit, announced or not, is too large: no data for pods only', async () => {
    for (const head of [http(200, Buffer.alloc(MAX_PAGE_BYTES + 1, ' ')), Buffer.concat([Buffer.from('HTTP/1.1 200 OK\r\n\r\n'), Buffer.alloc(MAX_PAGE_BYTES + 1, ' ')])]) {
      const { result } = await run(({ path }) => (path === PODS ? head : list('DeploymentList', [deployment('a', 1, 1)])));
      expect(levels(result)).toMatchObject({ ready_replicas: 'ok', restarts: 'too_large' });
    }
  });
  it('a name that is not a name, or that reflects the token, is not shown', async () => {
    const { result } = await run(answers([pod('a', { waiting: 'CrashLoopBackOff' }), pod(`x-${TOKEN}`, { waiting: 'CrashLoopBackOff' })], [deployment('<b>', 1, 0)]));
    expect(result.payload).toMatchObject({ pods: { crash_loop: ['a', null] }, deployments: { not_ready: [{ name: null }] } });
    expect(JSON.stringify(result)).not.toContain(TOKEN);
  });
  it('the payload is bounded and fits the contract', async () => {
    const many = Array.from({ length: 100 }, (_v, i) => pod(`p${i}`, { waiting: 'CrashLoopBackOff', ageMs: 60_000, restarts: [9] }));
    const { result } = await run(answers(many, Array.from({ length: 100 }, (_v, i) => deployment(`d${i}`, 5, 0))));
    expect(JsonPayload.safeParse(result.payload).success).toBe(true);
    const payload = result.payload as { pods: { crash_loop: unknown[]; restarts: unknown[] }; deployments: { not_ready: unknown[] } };
    expect([payload.pods.crash_loop.length, payload.pods.restarts.length, payload.deployments.not_ready.length]).toEqual([20, 20, 20]);
  });
});

describe('JSON', () => {
  const code = (body: string | Buffer): string => {
    try {
      parseJson(Buffer.from(body));
    } catch (error) {
      return error instanceof Error ? error.message : 'other';
    }
    return 'ok';
  };
  it('counts values and depth before it parses, exactly', () => {
    const items = (n: number) => `[${'1,'.repeat(n - 1)}1]`;
    expect(code(items(LIMITS.values))).toBe('ok');
    expect(code(items(LIMITS.values + 1))).toBe('too_large');
    expect(code('['.repeat(LIMITS.depth) + ']'.repeat(LIMITS.depth))).toBe('ok');
    expect(code('['.repeat(LIMITS.depth + 1) + ']'.repeat(LIMITS.depth + 1))).toBe('too_large');
    expect(code('['.repeat(1_000_000))).toBe('too_large');
  });
  it('does not count what is inside a string', () => {
    const text = JSON.stringify({ a: `${'[,{\\"'.repeat(LIMITS.values)}` });
    expect(code(text)).toBe('ok');
    expect(parseJson(Buffer.from('{"a":"\\\\","b":["\\"[["]}'))).toEqual({ a: '\\', b: ['"[['] });
  });
});

describe('deadline', () => {
  it('covers all pages together', async () => {
    let n = 0;
    const start = performance.now();
    const server = await serve((_r, socket) => {
      n += 1;
      setTimeout(() => socket.end(http(200, JSON.stringify(list('PodList', [pod(`p${n}`)], `c${n}`)))), 60);
      return null;
    });
    const { result, sockets } = await clientSockets(() => runK8s(K8S_SAMPLE, options(server.port, { timeoutMs: 300 })));
    expect(result).toMatchObject({ outcome: 'fail', error: { code: 'timeout' } });
    expect(performance.now() - start).toBeLessThan(1200);
    expect(n).toBeGreaterThan(1);
    expect(sockets.every((s) => s.destroyed)).toBe(true);
  });
});

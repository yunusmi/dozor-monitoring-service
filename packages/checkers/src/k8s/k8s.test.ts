import { CONFIGS } from '@dozor/contracts/checks';
import { JsonPayload } from '@dozor/contracts/common';
import { afterEach, describe, expect, it } from 'vitest';
import { clientSockets, http, loopback } from '../node/shared/testing/server.ts';
import { testCertificate } from '../node/shared/testing/x509.ts';
import type { OutcomeRules } from '../node/shared/result.ts';
import { QUIET_OUTCOMES, STRICT, collidingNumbers } from '../node/shared/testing/rules.ts';
import { LIMITS, beginsLikeList, parseJson } from './json.ts';
import type { K8sOptions, K8sRules } from './k8s.ts';
import { MAX_PAGES, MAX_PAGE_BYTES, MAX_RUN_BYTES, PAGE_SIZE, k8sConfigProblem, k8sTokenProblem, runK8s } from './k8s.ts';
import type { Answer, Api, PodOptions } from './testing/api.ts';
import { MAX_CONTAINERS } from './restarts.ts';
import { RULES } from './testing/rules.ts';
import { DEPLOYMENTS, K8S_SAMPLE, PODS, SERVER_NOW, TOKEN, answers, api, deployment, k8sConfig, list, pod } from './testing/api.ts';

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

const rules = RULES;
const withOutcomes = (change: Partial<OutcomeRules>): Partial<K8sOptions> => ({ rules: { ...rules, outcomes: { ...rules.outcomes, ...change } } });
const options = (extra: Partial<K8sOptions> = {}): K8sOptions => ({
  timeoutMs: 5000,
  approve: loopback().approve,
  token: TOKEN,
  ca: certificate.cert,
  nowMs: SERVER_NOW,
  previous: null,
  rules,
  ...extra,
});
const run = async (answer: Answer, extra: Partial<K8sOptions> = {}, config: object = {}) => {
  const server = await serve(answer);
  return { server, result: await runK8s(k8sConfig(server.port, config), options(extra)) };
};
/** A config of a server that is never reached. */
const NOWHERE = k8sConfig(1);
const levels = (result: Awaited<ReturnType<typeof runK8s>>) => Object.fromEntries(result.conditions.map((c) => [c.name, c.reason ?? c.level]));
const twoReady = [pod('api-1'), pod('api-2')];

describe('config and options', () => {
  it('the sample of the contract is a valid config in both directions', () => {
    expect(CONFIGS.k8s('req').safeParse(K8S_SAMPLE).success).toBe(true);
    expect(k8sConfigProblem(K8S_SAMPLE, rules)).toBeNull();
    for (const selector of ['a=b,c!=d', 'env in (a, b)', '!x', 'app.kubernetes.io/part-of=padel']) expect(k8sConfigProblem({ ...K8S_SAMPLE, selector }, rules)).toBeNull();
  });
  it.each([
    ['fails', 0, 'max_restarts_10m'],
    ['fails', 1, undefined],
    ['passes', 0, undefined],
  ] as const)('a limit that %s at %i restarts, refused (%s) when it is saved and when it runs', async (restartsAtLimit, max_restarts_10m, field) => {
    const config = { ...K8S_SAMPLE, max_restarts_10m };
    expect(k8sConfigProblem(config, { restartsAtLimit })?.params.field).toBe(field);
    const result = await runK8s(config, options({ rules: { ...rules, restartsAtLimit }, approve: () => Promise.resolve(null) }));
    expect(result.error).toMatchObject(field === undefined ? { code: 'address_refused' } : { code: 'config_invalid', params: { field } });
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
    ['api_url', { api_url: undefined }],
    ['api_url', { api_url: 'x' }],
    ['api_url', { api_url: 'http://k8s.test' }],
    ['api_url', { api_url: 'https://user:pw@k8s.test' }],
    ['api_url', { api_url: 'https://k8s.test/?a=b' }],
    ['api_url', { api_url: 'https://k8s.test/#a' }],
    ['api_url', { api_url: 'https://k8s.test:0' }],
    ['token', { token: undefined }],
    ['token', { token: 'the token itself' }],
    ['min_ready_pct', { min_ready_pct: undefined }],
    ['min_ready_pct', { min_ready_pct: 0 }],
    ['min_ready_pct', { min_ready_pct: 101 }],
    ['min_ready_pct', { min_ready_pct: 99.5 }],
  ])('%s: refused when it is saved and when it runs, nothing is sent', async (field, change) => {
    const bad = { ...K8S_SAMPLE, ...change };
    expect(k8sConfigProblem(bad, rules)).toMatchObject({ code: 'config_invalid', params: { field } });
    const { result, sockets } = await clientSockets(() => runK8s(bad, options()));
    expect(result).toMatchObject({ outcome: 'no_data', error: { code: 'config_invalid', params: { field } } });
    expect(sockets).toEqual([]);
  });

  it.each([
    ['secret_missing', ''],
    ['secret_missing', undefined],
    ['secret_missing', null],
    ['options_invalid', 'a\n'],
    ['options_invalid', 'a b'],
    ['options_invalid', 'ключ'],
    ['options_invalid', 'a'.repeat(16_385)],
  ])('%s: the same when the token is saved and when it is used, nothing is sent', async (code, token) => {
    expect(k8sTokenProblem(token)?.code).toBe(code);
    expect(k8sTokenProblem(TOKEN)).toBeNull();
    const { result, sockets } = await clientSockets(() => runK8s(NOWHERE, options({ token: token as string })));
    expect(result).toMatchObject({ outcome: 'no_data', error: { code, params: { field: 'token' } } });
    expect(sockets).toEqual([]);
  });
  it.each([
    // The config names a CA, its value is missing.
    ['secret_missing', {}, { ca: null }],
    ['secret_missing', {}, { ca: '' }],
    // A value the config does not ask for: the config decides, never an option on its own.
    ['options_invalid', { ca: undefined }, {}],
    // A value that is not a certificate.
    ['options_invalid', {}, { ca: 'x' }],
    ['options_invalid', {}, { ca: '-----BEGIN CERTIFICATE-----\nAAAA\n-----END CERTIFICATE-----' }],
  ])('%s: the CA of the options and of the config disagree, nothing is sent', async (code, cfg, extra) => {
    const { result, sockets } = await clientSockets(() => runK8s(k8sConfig(1, cfg), options(extra)));
    expect(result).toMatchObject({ outcome: 'no_data', error: { code, params: { field: 'ca' } } });
    expect(sockets).toEqual([]);
  });

  it.each(Object.keys(rules))('rule %s has no default', async (field) => {
    const broken = options({ rules: { ...rules, [field]: undefined } });
    expect(await runK8s(NOWHERE, broken)).toMatchObject({ outcome: 'no_data', error: { code: 'options_invalid', params: { field } } });
  });
  it.each([
    ['deploymentSelector', { rules: { ...rules, deploymentSelector: 'a=b&limit=1' } }],
    ['deploymentSelector', { rules: { ...rules, deploymentSelector: 'a'.repeat(1025) } }],
    ['denied', { rules: { ...rules, outcomes: { ...rules.outcomes, denied: 'x' } } }],
    ['nowMs', { nowMs: NaN }],
    ['timeoutMs', { timeoutMs: 1.5 }],
    ['rules', { rules: undefined }],
  ])('%s out of bounds', async (field, change) => {
    const broken = { ...options(), ...change } as unknown as K8sOptions;
    expect((await runK8s(NOWHERE, broken)).error).toMatchObject({ code: 'options_invalid', params: { field } });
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

  it('deployments have a selector of their own when the caller says so (Q-59)', async () => {
    const { server } = await run(answers(twoReady, []), { rules: { ...rules, deploymentSelector: 'tier in (web)' } });
    expect(server.asked.map((a) => a.query.get('labelSelector'))).toEqual(['app=api', 'tier in (web)']);
  });

  it('a path prefix of the API server is kept', async () => {
    const server = await serve(({ path }) => (path === `/k8s/c1${PODS}` ? list('PodList', []) : list('DeploymentList', [])));
    await runK8s(k8sConfig(server.port, { api_url: `https://k8s.test:${server.port}/k8s/c1/` }), options());
    expect(server.asked.map((a) => a.path)).toEqual([`/k8s/c1${PODS}`, `/k8s/c1${DEPLOYMENTS}`]);
  });

  it.each([
    ['another CA', testCertificate({ dns: ['k8s.test'] }).cert],
    ['the built-in roots', null],
  ])('%s does not know the server: the token is not sent', async (_name, ca) => {
    const server = await serve(answers(twoReady, []));
    const result = await runK8s(k8sConfig(server.port, ca === null ? { ca: undefined } : {}), options({ ca }));
    expect(result).toMatchObject({ outcome: 'fail', error: { code: 'tls_verify_failed' } });
    expect(server.asked).toEqual([]);
  });

  it('a certificate of another name: the token is not sent', async () => {
    const server = await serve(answers(twoReady, []));
    const result = await runK8s(k8sConfig(server.port, { api_url: `https://other.test:${server.port}` }), options());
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
  const ready = async (deployments: readonly unknown[], change: Partial<K8sRules> = {}, pods: readonly unknown[] = twoReady, config: object = {}) =>
    (await run(answers(pods, deployments), { rules: { ...rules, ...change } }, config)).result.conditions.find((c) => c.name === 'ready_replicas');
  /** `min_ready_pct` of the config. */
  const pct = async (deployments: readonly unknown[], min_ready_pct: number, change: Partial<K8sRules> = {}) => ready(deployments, change, twoReady, { min_ready_pct });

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
    expect((await pct([deployment('api', desired, n)], minReadyPct))?.level).toBe(level);
  });

  it('a missing readyReplicas is zero, as the API server writes it', async () => {
    expect(await ready([deployment('api', 1, undefined)])).toMatchObject({ level: 'failed', reason: 'not_ready', params: { ready: 0, desired: 1, failing: 1 } });
  });
  it('every deployment counts for itself', async () => {
    expect(await pct([deployment('big', 1000, 1000), deployment('small', 1, 0)], 90)).toMatchObject({ level: 'failed', params: { failing: 1 } });
  });
  it('or all deployments together, when the caller says so (Q-59)', async () => {
    const both = [deployment('big', 99, 99), deployment('small', 1, 0)];
    expect(await pct(both, 99, { readyScope: 'total' })).toMatchObject({ level: 'ok', params: { ready: 99, desired: 100, failing: 0 } });
    expect(await pct(both, 100, { readyScope: 'total' })).toMatchObject({ level: 'failed', params: { failing: 1 } });
    expect(await ready([deployment('big', 1, 9), deployment('small', 1, 0)], { readyScope: 'total' })).toMatchObject({ level: 'failed', params: { ready: 1, desired: 2 } });
  });
  it.each([
    ['failedPods', { phase: 'Failed', ready: 'False' }],
    ['succeededPods', { phase: 'Succeeded', ready: 'False' }],
    ['terminatingPods', { deleted: true, ready: 'False' }],
  ] as const)('%s are what the caller says (Q-59)', async (rule, o) => {
    expect(await ready([], { [rule]: 'count' }, [pod('a'), pod('b', o)])).toMatchObject({ level: 'failed', params: { ready: 1, desired: 2 } });
    expect(await ready([], { [rule]: 'ignore' }, [pod('a'), pod('b', o)])).toMatchObject({ level: 'ok', params: { ready: 1, desired: 1 } });
  });
  const gone: readonly (readonly [string, Partial<K8sRules>, PodOptions])[] = [
    ['failed', { failedPods: 'ignore' }, { phase: 'Failed', ready: 'False' }],
    ['finished', { succeededPods: 'ignore' }, { phase: 'Succeeded', ready: 'False' }],
    ['being deleted', { terminatingPods: 'ignore' }, { deleted: true, ready: 'False' }],
  ];
  it.each(gone)('all pods are %s and left out: nothing is there to judge, that is never "scaled to zero"', async (_name, change, o) => {
    const ask = async (extra: Partial<K8sRules>) => (await run(answers([pod('a', o), pod('b', o)], []), { rules: { ...rules, ...change, ...extra } })).result;
    for (const scaledToZero of ['ok', 'no_data'] as const) {
      const fail = await ask({ scaledToZero, nothingSelected: 'fail' });
      expect(fail.outcome).toBe('fail');
      expect(levels(fail)).toEqual({ ready_replicas: 'nothing_selected', restarts: 'nothing_selected', crash_loop: 'nothing_selected' });
      expect((await ask({ scaledToZero, nothingSelected: 'no_data' })).outcome).toBe('no_data');
      expect((await ask({ scaledToZero, nothingSelected: 'fail', withoutDeployments: 'no_data' })).outcome).toBe('fail');
    }
  });
  it('the deployments want replicas and their pods are not found: restarts and loops are not "none"', async () => {
    const ask = async (extra: Partial<K8sRules>, d = deployment('api', 2, 2)) => (await run(answers([], [d]), { rules: { ...rules, ...extra } })).result;
    expect(await ask({ nothingSelected: 'fail' })).toMatchObject({ outcome: 'fail' });
    expect(levels(await ask({}))).toEqual({ ready_replicas: 'ok', restarts: 'nothing_selected', crash_loop: 'nothing_selected' });
    // Zero replicas are wanted: no pod is what was asked for.
    expect(levels(await ask({ nothingSelected: 'fail' }, deployment('api', 0, 0)))).toEqual({ ready_replicas: 'ok', restarts: 'ok', crash_loop: 'ok' });
  });
  it('zero replicas and no deployments are a failure when the caller says so', async () => {
    expect(await ready([deployment('a', 0, 0)], { scaledToZero: 'fail' })).toMatchObject({ level: 'failed', reason: 'scaled_to_zero' });
    expect(await ready([], { withoutDeployments: 'fail' })).toMatchObject({ level: 'failed', reason: 'no_deployments' });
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
    const first = await runK8s(k8sConfig(server.port), options({ rules: { ...rules, ...change } }));
    pods = after;
    return runK8s(k8sConfig(server.port), options({ rules: { ...rules, ...change }, nowMs: SERVER_NOW + 30_000, previous: JSON.parse(JSON.stringify(first.state)) }));
  };
  // Running for a short time only: nothing can be concluded from the start time.
  const p = (name: string, restarts: number) => pod(name, { restarts: [restarts], runningForMs: 1000 });

  it('more than the limit fails, exactly the limit does not (K1)', async () => {
    expect(levels(await twice([p('a', 10)], [p('a', 14)]))).toMatchObject({ restarts: 'threshold' });
    const exact = await twice([p('a', 0)], [p('a', 3)]);
    expect(levels(exact)).toMatchObject({ restarts: 'ok' });
    expect(exact.outcome).toBe('ok');
  });
  it('exactly the limit fails when the caller says so (Q-59)', async () => {
    expect(levels(await twice([p('a', 0)], [p('a', 3)], { restartsAtLimit: 'fails' }))).toMatchObject({ restarts: 'threshold' });
    expect(levels(await twice([p('a', 0)], [p('a', 2)], { restartsAtLimit: 'fails' }))).toMatchObject({ restarts: 'ok' });
  });
  it('restarts of ephemeral containers are what the caller says (Q-59)', async () => {
    const debug = pod('a');
    const status = debug.status as Record<string, unknown>;
    const withDebug = { ...debug, status: { ...status, ephemeralContainerStatuses: [{ name: 'debug', restartCount: 0, state: { waiting: { reason: 'CrashLoopBackOff' } } }] } };
    const ask = async (ephemeralContainers: 'count' | 'ignore') => levels((await run(answers([withDebug], []), { rules: { ...rules, ephemeralContainers } })).result);
    expect(await ask('count')).toMatchObject({ crash_loop: 'crash_loop' });
    expect(await ask('ignore')).toMatchObject({ crash_loop: 'ok' });
  });
  it.each(['Running', 'Unknown', 'Succeeded'])('statuses of init containers do not replace those of a pod that ran (%s)', async (phase) => {
    const { result } = await run(answers([pod('a', { phase, init: [0], restarts: [] })], [deployment('api', 1, 1)]), { rules: { ...rules, succeededPods: 'count' } });
    expect(levels(result)).toEqual({ ready_replicas: 'ok', restarts: 'statuses_missing', crash_loop: 'statuses_missing' });
  });
  it('a waiting pod has no statuses of its own yet, only those of init containers', async () => {
    const { result } = await run(answers([pod('a', { phase: 'Pending', init: [0], restarts: [] })], [deployment('api', 1, 1)]));
    expect(levels(result)).toMatchObject({ restarts: 'ok', crash_loop: 'ok' });
  });
  it('more containers than the state takes: restarts are what the caller says, nothing is kept, the rest is judged', async () => {
    const many = Array.from({ length: Math.ceil((MAX_CONTAINERS + 1) / 100) }, (_v, i) => pod(`p${i}`, { restarts: Array.from({ length: 100 }, () => 0) }));
    const { result } = await run(answers(many, [deployment('api', 1, 1)]));
    expect(result.state).toBeNull();
    expect(levels(result)).toEqual({ ready_replicas: 'ok', restarts: 'too_large', crash_loop: 'ok' });
    expect((await run(answers(many, []), withOutcomes({ overLimit: 'fail' }))).result.conditions.find((c) => c.name === 'restarts')?.level).toBe('failed');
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
    const other = await runK8s(k8sConfig(server.port, { selector: 'app=other' }), options());
    const later = { nowMs: SERVER_NOW + 30_000, previous: other.state };
    expect(levels(await runK8s(k8sConfig(server.port), options(later)))).toMatchObject({ restarts: 'history_incomplete' });
    expect(levels(await runK8s(k8sConfig(server.port, { namespace: 'stage', selector: 'app=other' }), options(later)))).toMatchObject({ restarts: 'history_incomplete' });
  });
  it('restarts of init containers count', async () => {
    const result = await twice([pod('a', { init: [0], runningForMs: 1000 })], [pod('a', { init: [4], runningForMs: 1000 })]);
    expect(levels(result)).toMatchObject({ restarts: 'threshold' });
  });
  it('CrashLoopBackOff fails at once, in init containers too', async () => {
    const { result } = await run(answers([pod('ok'), pod('bad', { waiting: 'CrashLoopBackOff' })], [deployment('api', 2, 2)]));
    expect(result).toMatchObject({ outcome: 'fail', payload: { pods: { crash_loop: ['bad'] } } });
    expect(result.conditions.find((c) => c.name === 'crash_loop')).toMatchObject({ level: 'failed', reason: 'crash_loop', params: { pods: 1 } });
    const init = pod('bad', { phase: 'Pending', init: [1], waiting: 'CrashLoopBackOff', restarts: [] });
    expect(levels((await run(answers([init], []))).result)).toMatchObject({ crash_loop: 'crash_loop' });
  });
  it.each(['ContainerCreating', 'ImagePullBackOff', 'crashloopbackoff'])('%s is not CrashLoopBackOff', async (waiting) => {
    expect(levels((await run(answers([pod('a', { waiting })], []))).result)).toMatchObject({ crash_loop: 'ok' });
  });
  it('a running pod without statuses is no data for both', async () => {
    const { result } = await run(answers([pod('a', { noStatuses: true })], [deployment('api', 1, 1)]));
    expect(levels(result)).toEqual({ ready_replicas: 'ok', restarts: 'statuses_missing', crash_loop: 'statuses_missing' });
  });
  it('statuses that are missing alert when the caller says so, and an incomplete history does not hide them', async () => {
    const change = withOutcomes({ partlyUnreachable: 'fail' });
    const { result } = await run(answers([pod('a', { noStatuses: true }), p('b', 10)], [deployment('api', 1, 1)]), change);
    expect(result.conditions.map((c) => [c.name, c.level, c.reason])).toEqual([['ready_replicas', 'ok', null], ['restarts', 'failed', 'statuses_missing'], ['crash_loop', 'failed', 'statuses_missing']]);
    const quiet = await run(answers([pod('a', { noStatuses: true }), p('b', 10)], [deployment('api', 1, 1)]));
    expect(levels(quiet.result)).toMatchObject({ restarts: 'history_incomplete', crash_loop: 'statuses_missing' });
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

  it('nothing selected is a failure when the caller says so (Q-59)', async () => {
    const { result } = await run(({ path }) => list(path === PODS ? 'PodList' : 'DeploymentList', []), { rules: { ...rules, nothingSelected: 'fail' } });
    expect(result.conditions.map((c) => [c.level, c.reason])).toEqual([['failed', 'nothing_selected'], ['failed', 'nothing_selected'], ['failed', 'nothing_selected']]);
  });
  it('a part that may not be read is a failure when the caller says so (Q-59)', async () => {
    const { result } = await run(({ path }) => (path === PODS ? list('PodList', twoReady) : http(403, '')), withOutcomes({ partlyDenied: 'fail' }));
    expect(result).toMatchObject({ outcome: 'fail', conditions: [{ name: 'ready_replicas', level: 'failed', reason: 'forbidden' }, { level: 'ok' }, { level: 'ok' }] });
  });

  it('neither list can be read, for different reasons: the one that judges the target is the answer', async () => {
    const quiet = { rules: { ...rules, outcomes: QUIET_OUTCOMES } };
    const expired: Answer = ({ query }) => (query.get('continue') === null ? list('DeploymentList', [], 'c') : http(410, ''));
    expect((await run((r, s) => (r.path === PODS ? http(403, '') : expired(r, s)), quiet)).result).toMatchObject({ outcome: 'fail', error: { code: 'list_expired' } });
    const expiredPods: Answer = ({ query }) => (query.get('continue') === null ? list('PodList', [], 'c') : http(410, ''));
    expect((await run((r, s) => (r.path === PODS ? expiredPods(r, s) : http(403, '')), quiet)).result).toMatchObject({ outcome: 'fail', error: { code: 'list_expired' } });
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
  ])('%i to everything is a failure whatever the rules are (Q-59, owner 2026-12-23, T-422)', async (status, code) => {
    for (const outcomes of [rules.outcomes, QUIET_OUTCOMES, STRICT]) {
      const { result } = await run(() => http(status, ''), { rules: { ...rules, outcomes } });
      expect(result).toMatchObject({ outcome: 'fail', level: 'failed', error: { code, params: {} }, conditions: [] });
    }
  });
  it('401 to one list and 403 to the other: a failure whatever the rules are', async () => {
    for (const [podsStatus, deploymentsStatus] of [[401, 403], [403, 401]] as const) {
      const { result } = await run(({ path }) => http(path === PODS ? podsStatus : deploymentsStatus, ''), { rules: { ...rules, outcomes: QUIET_OUTCOMES } });
      expect(result).toMatchObject({ outcome: 'fail', level: 'failed' });
      expect(['auth_failed', 'forbidden']).toContain(result.error?.code);
    }
  });
  it('a 403 to one list only stays partly denied (Q-59 unchanged)', async () => {
    const { result } = await run(({ path }) => (path === PODS ? list('PodList', twoReady) : http(403, '')), { rules: { ...rules, outcomes: QUIET_OUTCOMES } });
    expect(result).toMatchObject({ outcome: 'no_data', error: null });
  });
  it('a caller that asks for a denial to be no data is refused', async () => {
    const outcomes = { ...QUIET_OUTCOMES, denied: 'no_data' } as unknown as OutcomeRules;
    expect((await run(() => http(401, ''), { rules: { ...rules, outcomes } })).result).toMatchObject({ outcome: 'no_data', error: { code: 'options_invalid', params: { field: 'denied' } } });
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
  it('a token that expires again and again ends, as a failure of the server', async () => {
    let n = 0;
    const { result } = await run(
      only(({ query }) => {
        n += 1;
        return query.get('continue') === null ? list('PodList', page(0, 100), 'c') : http(410, '');
      }),
    );
    expect(levels(result)).toEqual({ ready_replicas: 'ok', restarts: 'list_expired', crash_loop: 'list_expired' });
    expect(result.outcome).toBe('fail');
    expect(n).toBe(4);
  });
  it('exactly the limit of pages is read, one more is too large: no data', async () => {
    const pages = (last: number): Answer =>
      only(({ query }) => {
        const n = Number(query.get('continue')?.slice(1) ?? '0');
        return list('PodList', page(n * 10, 10), n + 1 < last ? `c${n + 1}` : undefined);
      });
    expect((await run(pages(MAX_PAGES))).result.payload).toMatchObject({ pods: { total: MAX_PAGES * 10 } });
    expect(levels((await run(pages(MAX_PAGES + 1))).result)).toMatchObject({ ready_replicas: 'ok', restarts: 'too_large', crash_loop: 'too_large' });
  });
  it('a server that does not know the limit of a page is a limit of the checker', async () => {
    const answer = only(() => list('PodList', page(0, PAGE_SIZE + 1)));
    expect(levels((await run(answer)).result)).toMatchObject({ ready_replicas: 'ok', restarts: 'too_large', crash_loop: 'too_large' });
    expect((await run(answer, withOutcomes({ overLimit: 'fail' }))).result.outcome).toBe('fail');
  });
  it('the bytes of all pages, kinds and repeated lists together are limited', async () => {
    let sent = 0;
    const big = 'x'.repeat(MAX_PAGE_BYTES - 1000);
    const { server, result } = await run(({ path, query }) => {
      sent += 1;
      return { ...list(path === PODS ? 'PodList' : 'DeploymentList', [], query.get('continue') === null ? 'c' : `c${sent}`), filler: big };
    }, { timeoutMs: 20_000 });
    // Six answers are 48 MB and nothing is left, neither for this list nor for the other one.
    expect(server.asked.length).toBeLessThanOrEqual(Math.ceil(MAX_RUN_BYTES / MAX_PAGE_BYTES) + 2);
    expect(result).toMatchObject({ outcome: 'no_data', error: { code: 'too_large' } });
  });
  it.each([
    ['the same token again', only(() => list('PodList', [pod('a')], 'same'))],
    ['the same pod on two pages', only(({ query }) => list('PodList', [pod('a')], query.get('continue') === null ? 'c' : undefined))],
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
    ['no restarts', list('PodList', [container({ restartCount: undefined })])],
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
    const body = Buffer.concat([Buffer.from('{\n  "kind": "PodList",'), Buffer.alloc(MAX_PAGE_BYTES, ' ')]);
    const chunked = Buffer.concat([Buffer.from(`HTTP/1.1 200 OK\r\nTransfer-Encoding: chunked\r\n\r\n${body.length.toString(16)}\r\n`), body, Buffer.from('\r\n0\r\n\r\n')]);
    for (const head of [http(200, body), chunked]) {
      const { result } = await run(({ path }) => (path === PODS ? head : list('DeploymentList', [deployment('a', 1, 1)])));
      expect(levels(result)).toMatchObject({ ready_replicas: 'ok', restarts: 'too_large' });
    }
  });
  it.each([
    ['a large page of HTML', http(200, Buffer.alloc(MAX_PAGE_BYTES + 1, '<p>')), 'bad_response'],
    ['a large document of another kind', http(200, Buffer.concat([Buffer.from('{"kind":"ConfigMapList"'), Buffer.alloc(MAX_PAGE_BYTES, ' ')])), 'bad_response'],
    ['a list of something else with too many values', http(200, `{"kind":"Other","items":[${'1,'.repeat(LIMITS.values)}1]}`), 'bad_response'],
    ['a large error page of a proxy', http(502, Buffer.alloc(MAX_PAGE_BYTES + 1, 'x')), 'http_status'],
    ['a large page instead of an expired list', http(410, Buffer.alloc(MAX_PAGE_BYTES + 1, 'x')), 'http_status'],
    ['an error page that announces a huge size', Buffer.from('HTTP/1.1 503 X\r\nContent-Length: 99999999999\r\n\r\n'), 'http_status'],
  ])('%s is a failure of the target, not a limit of the checker', async (_name, answer, code) => {
    expect((await run(() => answer)).result).toMatchObject({ outcome: 'fail', error: { code } });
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
    const payload = result.payload as { pods: { crash_loop: unknown[] }; restarts: unknown[]; deployments: { not_ready: unknown[] } };
    expect([payload.pods.crash_loop.length, payload.restarts.length, payload.deployments.not_ready.length]).toEqual([20, 20, 20]);
  });
});

describe('JSON', () => {
  const code = (body: string | Buffer): string => {
    try {
      parseJson(Buffer.from(body), 'PodList');
    } catch (error) {
      return error instanceof Error ? error.message : 'other';
    }
    return 'ok';
  };
  it('counts values and depth before it parses, exactly', () => {
    // The object, the comma behind its kind and the array are three of the values.
    const items = (n: number, kind = 'PodList') => `{"kind": "${kind}","items":[${'1,'.repeat(n - 3)}1]}`;
    expect(code(items(LIMITS.values))).toBe('ok');
    expect(code(items(LIMITS.values + 1))).toBe('too_large');
    expect(code(items(LIMITS.values + 1, 'Other'))).toBe('bad_response');
    expect(code('['.repeat(LIMITS.depth) + ']'.repeat(LIMITS.depth))).toBe('ok');
    expect(code('['.repeat(LIMITS.depth + 1) + ']'.repeat(LIMITS.depth + 1))).toBe('bad_response');
    expect(code('['.repeat(1_000_000))).toBe('bad_response');
  });
  it.each([
    ['{"kind":"PodList",', true],
    [' \n{ "apiVersion": "v1", "kind": \n"PodList"', true],
    ['{"kind":"PodListX"', false],
    ['{"kind":"DeploymentList"', false],
    ['<p>"kind":"PodList"', false],
    ['["kind":"PodList"', false],
    [`{"a":"${'x'.repeat(600)}","kind":"PodList"`, false],
    ['', false],
  ])('%s: whether it begins like the list that was asked for', (text, expected) => expect(beginsLikeList(Buffer.from(text), 'PodList')).toBe(expected));
  it('a key is bounded, exactly; a long value is not', () => {
    const of = (n: number, after = '') => `{"${'k'.repeat(n)}"${after}:1}`;
    expect([of(LIMITS.key), of(LIMITS.key + 1), of(LIMITS.key + 1, ' \n\t'), `{"a":"${'v'.repeat(300_000)}"}`].map(code)).toEqual(['ok', 'bad_response', 'bad_response', 'ok']);
  });
  it('several answers with long texts do not add up', () => {
    // Texts of 16,384 characters and more are hashed by their length alone, so they must never become keys.
    const times = Array.from({ length: 12 }, (_v, run) => {
      const body = Buffer.from(JSON.stringify(Array.from({ length: 200 }, (_w, i) => `${run}-${i}-`.padEnd(16_400, 'x'))));
      const start = performance.now();
      parseJson(body, 'PodList');
      return performance.now() - start;
    });
    expect(Math.max(...times.slice(6)), JSON.stringify(times.map(Math.round))).toBeLessThan(Math.max(300, Math.max(...times.slice(0, 6)) * 4));
  });
  it.each([
    ['texts', (n: readonly string[]) => JSON.stringify(n)],
    ['keys', (n: readonly string[]) => JSON.stringify(Object.fromEntries(n.map((k) => [k, 0])))],
    ['texts of 16 digits', (n: readonly string[]) => JSON.stringify(n.map((k) => k.padStart(16, '1')))],
  ])('%s that look like numbers do not reach the string table as such', (_name, make) => {
    const numbers = collidingNumbers(60_000);
    const body = Buffer.from(make(numbers));
    const control = Buffer.from(make(numbers.map((n) => `x${n.slice(1)}`)));
    const time = (work: () => unknown): number => {
      const start = performance.now();
      work();
      return performance.now() - start;
    };
    const plain = time(() => parseJson(control, 'PodList'));
    // Before: 2 s. Now the same as texts that do not look like numbers, with room for a slow machine.
    expect(time(() => parseJson(body, 'PodList'))).toBeLessThan(Math.max(300, plain * 10));
  });
  it('many small answers do not add up: the string table keeps nothing that collides', () => {
    // Strings that are new in every answer. Kept in the table as numbers they cost 18 ms first and 236 ms in the seventh.
    const times = Array.from({ length: 40 }, (_v, run) => {
      const body = Buffer.from(JSON.stringify(Array.from({ length: 2050 }, (_w, i) => String((run * 2050 + i) * 65_536).slice(0, 10))));
      const start = performance.now();
      parseJson(body, 'PodList');
      return performance.now() - start;
    });
    const total = times.reduce((sum, t) => sum + t, 0);
    expect(total, JSON.stringify(times.map(Math.round))).toBeLessThan(800);
  });
  it('a name and a token of digits are read as they were sent', async () => {
    const answer: Answer = ({ path, query }) => {
      if (path !== PODS) return list('DeploymentList', [deployment('42', 1, 0)]);
      return query.get('continue') === null ? list('PodList', [pod('007', { waiting: 'CrashLoopBackOff' })], '1234567890') : list('PodList', [pod('a')]);
    };
    const { server, result } = await run(answer);
    expect(server.asked.map((a) => a.query.get('continue'))).toEqual([null, '1234567890', null]);
    expect(result.payload).toMatchObject({ pods: { total: 2, crash_loop: ['007'] }, deployments: { not_ready: [{ name: '42' }] } });
  });
  it('a digit string is told apart from every other one, longer ones and texts with digits stay as they are', () => {
    const texts = ['0', '1', '10', '01', '9'.repeat(16), '9'.repeat(17), '', '1a', 'a1', '-1', '1.5', ' 1'];
    expect(parseJson(Buffer.from(JSON.stringify(texts)), 'PodList')).toEqual(['A', 'B', 'B0', 'A1', `J${'9'.repeat(15)}`, '9'.repeat(17), '', '1a', 'a1', '-1', '1.5', ' 1']);
    expect(parseJson(Buffer.from('{"1":1,"a":"\\"1","b\\\\":"12"}'), 'PodList')).toEqual({ B: 1, a: '"1', 'b\\': 'B2' });
  });
  it.each(['"\\u0031"', '["\\u0031\\u0032"]', '{"1\\u0032":0}', '"\\u003112"'])('%s: a number written with escapes is refused', (text) => expect(code(text)).toBe('bad_response'));
  it.each(['"\\u0041"', '"1\\n"', '"\\u0031a"', `"${'\\u0031'.repeat(17)}"`])('%s: other escapes are not', (text) => expect(code(text)).toBe('ok'));
  it('does not count what is inside a string', () => {
    const text = JSON.stringify({ a: `${'[,{\\"'.repeat(LIMITS.values)}` });
    expect(code(text)).toBe('ok');
    expect(parseJson(Buffer.from('{"a":"\\\\","b":["\\"[["]}'), 'PodList')).toEqual({ a: '\\', b: ['"[['] });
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
    const { result, sockets } = await clientSockets(() => runK8s(k8sConfig(server.port), options({ timeoutMs: 300 })));
    expect(result).toMatchObject({ outcome: 'fail', error: { code: 'timeout' } });
    expect(performance.now() - start).toBeLessThan(1200);
    expect(n).toBeGreaterThan(1);
    expect(sockets.every((s) => s.destroyed)).toBe(true);
  });
});

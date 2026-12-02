// Every state in which a condition is not known or empty, against every value of the rules that concern it. What a state
// means is written here a second time, so a state that falls through to "no data" or to ok is seen.
import { describe, expect, it } from 'vitest';
import type { FailureCode } from '../node/shared/failure.ts';
import { CheckFailure } from '../node/shared/failure.ts';
import type { Outcome } from '../node/shared/result.ts';
import { ALL_OUTCOMES, STRICT, vary } from '../node/shared/testing/rules.ts';
import type { K8sRules } from './k8s.ts';
import { judge } from './k8s.ts';
import type { Deployment, Pod } from './objects.ts';
import { readDeployment, readPod } from './objects.ts';
import { MAX_CONTAINERS } from './restarts.ts';
import type { PodOptions } from './testing/api.ts';
import { K8S_SAMPLE, SERVER_NOW, TOKEN, deployment, pod } from './testing/api.ts';
import { RULES } from './testing/rules.ts';

const strict: K8sRules = { ...RULES, withoutDeployments: 'fail', scaledToZero: 'fail', nothingSelected: 'fail', outcomes: STRICT };
const FILTERS = [
  [{}, { failedPods: 'ignore' }],
  [{}, { succeededPods: 'count' }],
  [{}, { terminatingPods: 'count' }],
] as const;
const ALL_RULES: readonly K8sRules[] = vary<K8sRules>(
  strict,
  ALL_OUTCOMES.filter((o) => o.denied === 'fail' && o.addressRefused === 'fail' && o.unsupported === 'fail').map((outcomes) => ({ outcomes })),
  [{}, { withoutDeployments: 'pods' }, { withoutDeployments: 'no_data' }],
  [{}, { scaledToZero: 'ok' }, { scaledToZero: 'no_data' }],
  [{}, { nothingSelected: 'no_data' }],
  ...FILTERS,
);

type Reading<T> = readonly T[] | FailureCode;
const reading = <T>(value: Reading<T>) =>
  typeof value === 'string' ? ({ ok: false, failure: new CheckFailure(value) } as const) : ({ ok: true, list: { items: value, serverNowMs: SERVER_NOW } } as const);
const p = (name: string, o: PodOptions = {}): Pod => readPod(pod(name, o), 'ignore');
const d = (desired: number, ready: number, name = 'api'): Deployment => readDeployment(deployment(name, desired, ready));
const run = (pods: Reading<Pod>, deployments: Reading<Deployment>, rules: K8sRules) =>
  judge(reading(pods), reading(deployments), {
    rules,
    config: K8S_SAMPLE,
    nowMs: SERVER_NOW,
    access: { apiUrl: 'https://k8s.test', token: TOKEN, ca: null },
    previous: null,
    startedAt: performance.now(),
  });

// ---- what a state means ----
type Meaning = (rules: K8sRules) => Outcome;
const ok: Meaning = () => 'ok';
const fail: Meaning = () => 'fail';
const never: Meaning = () => 'no_data';
const partlyDenied: Meaning = (r) => r.outcomes.partlyDenied;
const overLimit: Meaning = (r) => r.outcomes.overLimit;
const unreachable: Meaning = (r) => r.outcomes.partlyUnreachable;
const nothing: Meaning = (r) => r.nothingSelected;
const scaled: Meaning = (r) => r.scaledToZero;
/** The pods are judged, or readiness is not known because there is no deployment. */
const without =
  (pods: Meaning): Meaning =>
  (r) =>
    r.withoutDeployments === 'pods' ? pods(r) : r.withoutDeployments;
/** Every reason decides. */
const any =
  (...all: readonly Meaning[]): Meaning =>
  (rules) => {
    const found = all.map((meaning) => meaning(rules));
    return found.includes('fail') ? 'fail' : found.includes('no_data') ? 'no_data' : 'ok';
  };

type State = readonly [name: string, pods: Reading<Pod>, deployments: Reading<Deployment>, meaning: Meaning];
const two = [p('a'), p('b')];
const UNREAD: readonly (readonly [FailureCode, Meaning])[] = [['forbidden', partlyDenied], ['too_large', overLimit], ['list_expired', fail]];
const LEFT_OUT: readonly (readonly [string, PodOptions, (r: K8sRules) => boolean])[] = [
  ['failed', { phase: 'Failed', ready: 'False' }, (r) => r.failedPods === 'ignore'],
  ['finished', { phase: 'Succeeded', ready: 'False' }, (r) => r.succeededPods === 'ignore'],
  ['being deleted', { deleted: true, ready: 'False' }, (r) => r.terminatingPods === 'ignore'],
];
const leftOut = LEFT_OUT.flatMap(([name, o, ignored]): State[] => {
  const pods = [p('a', o), p('b', o)];
  const ifIgnored =
    (a: Meaning, b: Meaning): Meaning =>
    (r) =>
      ignored(r) ? a(r) : b(r);
  return [
    [`all pods are ${name}, no deployment`, pods, [], ifIgnored(any(without(nothing), nothing), without(fail))],
    [`all pods are ${name}, and wanted`, pods, [d(2, 0)], fail],
    [`all pods are ${name}, the deployment says they are ready`, pods, [d(2, 2)], ifIgnored(nothing, ok)],
    [`all pods are ${name}, zero are wanted`, pods, [d(0, 0)], scaled],
    ...UNREAD.map(([code, meaning]): State => [`all pods are ${name}, deployments ${code}`, pods, code, any(meaning, ifIgnored(nothing, ok))]),
    [`one pod is ${name}, no deployment`, [p('a'), p('b', o)], [], ifIgnored(without(ok), without(fail))],
  ];
});
const huge: Pod = { ...p('a'), containers: Array.from({ length: MAX_CONTAINERS + 1 }, (_v, i) => ({ name: `c${i}`, restarts: 0, crashLoop: false, oomKilled: false, runningSinceMs: null })) };
const restarting = p('a', { ageMs: 60_000, restarts: [9], runningForMs: 1000 });
const short = p('b', { restarts: [9], runningForMs: 1000 });

const STATES: readonly State[] = [
  ['healthy', two, [d(2, 2)], ok],
  ['healthy, one of the deployments wants nothing', two, [d(2, 2), d(0, 0, 'old')], ok],
  ['healthy, no deployment', two, [], without(ok)],
  ['nothing at all', [], [], nothing],
  ['zero are wanted', [], [d(0, 0)], scaled],
  ['zero are wanted, pods are still there', two, [d(0, 0)], scaled],
  ['no pods, and wanted', [], [d(2, 0)], fail],
  ['no pods, the deployment says they are ready', [], [d(2, 2)], nothing],
  ['no pods, the deployments disagree', [], [d(0, 0), d(2, 2, 'b')], nothing],
  ['a pod that is not ready, no deployment', [p('a'), p('b', { ready: 'False' })], [], without(fail)],
  ['a deployment that is not ready', two, [d(2, 1)], fail],
  ...UNREAD.flatMap(([code, meaning]): State[] => [
    [`pods ${code}`, code, [d(2, 2)], meaning],
    [`pods ${code}, a deployment that is not ready`, code, [d(2, 1)], fail],
    [`pods ${code}, no deployment`, code, [], meaning],
    [`pods ${code}, zero are wanted`, code, [d(0, 0)], any(meaning, scaled)],
    [`deployments ${code}`, two, code, meaning],
    [`deployments ${code}, no pods`, [], code, any(meaning, nothing)],
    [`deployments ${code}, a pod that loops`, [p('a', { waiting: 'CrashLoopBackOff' })], code, fail],
  ]),
  ...leftOut,
  ['a pod that loops', [p('a'), p('b', { waiting: 'CrashLoopBackOff' })], [d(2, 2)], fail],
  ['a pod that loops, next to one without statuses', [p('a', { noStatuses: true }), p('b', { waiting: 'CrashLoopBackOff' })], [d(2, 2)], fail],
  ['restarts over the limit', [restarting], [d(1, 1)], fail],
  ['restarts over the limit, next to a pod without statuses', [restarting, p('b', { noStatuses: true })], [d(2, 2)], fail],
  ['a pod without statuses', [p('a'), p('b', { noStatuses: true })], [d(2, 2)], unreachable],
  ['a pod without statuses, next to one with a short history', [p('a', { noStatuses: true }), short], [d(2, 2)], unreachable],
  ['a short history', [short], [d(1, 1)], never],
  ['more containers than can be followed', [huge], [d(1, 1)], overLimit],
];

describe('every state against every value of the rules', () => {
  it.each(STATES)('%s', (_name, pods, deployments, meaning) => {
    for (const rules of ALL_RULES) {
      const result = run(pods, deployments, rules);
      if (result.outcome !== meaning(rules)) expect([result.outcome, rules, result.conditions]).toEqual([meaning(rules), rules, result.conditions]);
    }
  });
  it('with every rule on fail only a complete correct answer is ok, and only what never alerts is no data; however pods are left out', () => {
    for (const rules of vary<K8sRules>(strict, [{}, { withoutDeployments: 'pods' }], ...FILTERS)) {
      const at = (outcome: Outcome) => STATES.filter(([, pods, deployments]) => run(pods, deployments, rules).outcome === outcome).map(([name]) => name);
      const pods = rules.withoutDeployments === 'pods';
      expect(at('ok')).toEqual([
        'healthy',
        'healthy, one of the deployments wants nothing',
        ...(pods ? ['healthy, no deployment'] : []),
        // Counted: the deployment is ready and none of its pods restarts or loops. Ignored: one pod is left, and it is ready.
        ...LEFT_OUT.flatMap(([name, , ignored]) =>
          ignored(rules) ? (pods ? [`one pod is ${name}, no deployment`] : []) : [`all pods are ${name}, the deployment says they are ready`],
        ),
      ]);
      expect(at('no_data')).toEqual(['a short history']);
    }
  });
});

// Check of the workloads of a namespace (DATA_MODEL `k8s`, K1): ready replicas, restarts in 10 minutes, CrashLoopBackOff.
// Two kinds of lists are read with GET and nothing else; no kubectl, no kubeconfig, no service account files.
import { createHash } from 'node:crypto';
import { CONFIGS } from '@dozor/contracts/checks';
import { parseConfig, problemOf } from '../node/shared/config.ts';
import { CheckFailure, toFailure } from '../node/shared/failure.ts';
import { httpGet } from '../node/shared/http.ts';
import type { CheckRun, Condition, Json, OutcomeRules, UnknownOutcome } from '../node/shared/result.ts';
import { condition, failedRun, finishedRun, graver, intOption, isRecord, oneOf, readOutcomes, safeName, unknownLevel, unknownOutcome } from '../node/shared/result.ts';
import type { RunOptions, Scope } from '../node/shared/scope.ts';
import { assertCa, inScope } from '../node/shared/scope.ts';
import { beginsLikeList, parseJson } from './json.ts';
import type { Deployment, Pod } from './objects.ts';
import { assertUnique, readDeployment, readList, readPod } from './objects.ts';
import type { K8sState, Range } from './restarts.ts';
import { MAX_CONTAINERS, readState, trackRestarts } from './restarts.ts';

export const MAX_PAGE_BYTES = 8 * 1024 * 1024;
export const PAGE_SIZE = 100;
export const MAX_PAGES = 20;
/** All answers of one run together. */
export const MAX_RUN_BYTES = 48 * 1024 * 1024;
/** Less than this is not asked for: the beginning of an answer must be seen to tell a large list from something else. */
const MIN_PAGE_BYTES = 4096;
const SELECTOR = /^[A-Za-z0-9._/=!,()<> -]+$/;
const MAX_SHOWN = 20;
const NAME = /^[a-z0-9]([a-z0-9.-]*[a-z0-9])?$/;
const MAX_TOKEN = 16_384;
const AT_LIMIT = ['passes', 'fails'] as const;

const Config = CONFIGS.k8s('res');

/** How the API server is reached. The contract has no keys for it: in the mockup it is the cluster of the agent. */
export interface K8sAccess {
  /** https only: the token must not leave over anything else. A path prefix is allowed, a query is not. */
  readonly apiUrl: string;
  readonly token: string;
  /** CA of the API server (PEM); null: the built-in roots. */
  readonly ca: string | null;
}

/** Nothing here has a default: what the documents do not say is stated by the caller. */
export interface K8sRules {
  /** K1 "ready replicas less than": percent of the wanted replicas, 1..100. */
  readonly minReadyPct: number;
  /** Every deployment is judged by itself, or all of them together. */
  readonly readyScope: 'each' | 'total';
  /** Whether max_restarts_10m is compared with each pod or with the sum of all selected pods. */
  readonly restartScope: 'pod' | 'total';
  /** Exactly max_restarts_10m restarts. `passes`: K1, "more than"; BUSINESS_LOGIC 3 does not list restarts. */
  readonly restartsAtLimit: 'passes' | 'fails';
  /** The selector finds pods but no deployment: judge the pods, or what it means that readiness is not known. */
  readonly withoutDeployments: 'pods' | UnknownOutcome;
  /** Every selected deployment wants 0 replicas. Only about deployments, never about pods that are gone or left out. */
  readonly scaledToZero: 'ok' | UnknownOutcome;
  /**
   * Nothing to judge: the selector (or the namespace) matches nothing, no pod is left after failedPods, succeededPods and
   * terminatingPods, or the deployments want replicas and their pods are not found. With no_data a typo and the loss of all
   * pods never alert.
   */
  readonly nothingSelected: UnknownOutcome;
  /** Labels of deployments and of their pods may differ; null: the selector of the check is used for both. */
  readonly deploymentSelector: string | null;
  /** Pods in phase Failed (an evicted pod stays until somebody deletes it), finished pods, pods being deleted. */
  readonly failedPods: 'count' | 'ignore';
  /** A finished pod is never Ready: with `count` and without deployments, the pod of every finished job fails for ever. */
  readonly succeededPods: 'count' | 'ignore';
  readonly terminatingPods: 'count' | 'ignore';
  readonly ephemeralContainers: 'count' | 'ignore';
  readonly outcomes: OutcomeRules;
}

export interface K8sOptions extends RunOptions {
  readonly access: K8sAccess;
  readonly nowMs: number;
  /**
   * `state` of the previous run, null for the first one. Without it restarts may be no_data, and for ever when the caller
   * loses it each time or runs less often than every 10 minutes.
   */
  readonly previous: unknown;
  readonly rules: K8sRules;
}

// ---- what is refused, by the same functions when a check is saved and when it runs ----
function readConfig(raw: unknown, restartsAtLimit: unknown) {
  const config = parseConfig(Config, raw);
  // `.` and `..` would become other paths of the API, also encoded.
  if (!/^[a-z0-9]([a-z0-9-]*[a-z0-9])?$/.test(config.namespace)) throw new CheckFailure('config_invalid', { field: 'namespace' });
  if (!SELECTOR.test(config.selector)) throw new CheckFailure('config_invalid', { field: 'selector' });
  // "Fails at 0 restarts" is always true. The contract allows the number, the rules allow the choice.
  if (oneOf('restartsAtLimit', restartsAtLimit, AT_LIMIT) === 'fails' && config.max_restarts_10m === 0) {
    throw new CheckFailure('config_invalid', { field: 'max_restarts_10m' });
  }
  return config;
}

/** What `runK8s` would refuse in this config with these rules, to be asked when a check is saved. */
export const k8sConfigProblem = (raw: unknown, rules: Pick<K8sRules, 'restartsAtLimit'>): CheckFailure | null =>
  problemOf(() => readConfig(raw, rules.restartsAtLimit));

function readAccess(raw: unknown): K8sAccess & { readonly url: URL } {
  if (!isRecord(raw)) throw new CheckFailure('options_invalid', { field: 'access' });
  const { apiUrl, token, ca } = raw;
  if (typeof token !== 'string' || token === '') throw new CheckFailure('secret_missing', { field: 'token' });
  // A space or line end would end the header, anything outside ASCII cannot be sent.
  if (token.length > MAX_TOKEN || !/^[\x21-\x7e]+$/.test(token)) throw new CheckFailure('options_invalid', { field: 'token' });
  if (ca !== null && typeof ca !== 'string') throw new CheckFailure('options_invalid', { field: 'ca' });
  assertCa(ca);
  const url = typeof apiUrl === 'string' && apiUrl.length <= 2048 ? URL.parse(apiUrl) : null;
  if (url === null || url.username !== '' || url.password !== '' || url.search !== '' || url.hash !== '' || url.port === '0') {
    throw new CheckFailure('options_invalid', { field: 'apiUrl' });
  }
  if (url.protocol !== 'https:') throw new CheckFailure('plaintext_refused', { field: 'apiUrl' });
  return { apiUrl: url.href, token, ca, url };
}

export const k8sAccessProblem = (raw: unknown): CheckFailure | null => problemOf(() => readAccess(raw));

function readRules(raw: unknown): K8sRules {
  if (!isRecord(raw)) throw new CheckFailure('options_invalid', { field: 'rules' });
  const { deploymentSelector } = raw;
  if (deploymentSelector !== null && (typeof deploymentSelector !== 'string' || deploymentSelector.length > 1024 || !SELECTOR.test(deploymentSelector))) {
    throw new CheckFailure('options_invalid', { field: 'deploymentSelector' });
  }
  return {
    minReadyPct: intOption('minReadyPct', raw.minReadyPct, 1, 100),
    readyScope: oneOf('readyScope', raw.readyScope, ['each', 'total']),
    restartScope: oneOf('restartScope', raw.restartScope, ['pod', 'total']),
    restartsAtLimit: oneOf('restartsAtLimit', raw.restartsAtLimit, AT_LIMIT),
    withoutDeployments: oneOf('withoutDeployments', raw.withoutDeployments, ['pods', 'fail', 'no_data']),
    scaledToZero: oneOf('scaledToZero', raw.scaledToZero, ['ok', 'fail', 'no_data']),
    nothingSelected: unknownOutcome('nothingSelected', raw.nothingSelected),
    deploymentSelector,
    failedPods: oneOf('failedPods', raw.failedPods, ['count', 'ignore']),
    succeededPods: oneOf('succeededPods', raw.succeededPods, ['count', 'ignore']),
    terminatingPods: oneOf('terminatingPods', raw.terminatingPods, ['count', 'ignore']),
    ephemeralContainers: oneOf('ephemeralContainers', raw.ephemeralContainers, ['count', 'ignore']),
    outcomes: readOutcomes(raw.outcomes),
  };
}

// ---- lists ----
interface Listed<T> {
  readonly items: readonly T[];
  readonly serverNowMs: number | null;
}

interface Client {
  readonly scope: Scope;
  readonly access: K8sAccess & { readonly url: URL };
  /** Of the whole run: pages, kinds and repeated lists together. */
  bytesLeft: number;
}

interface ListRequest<T> {
  readonly path: string;
  readonly kind: string;
  readonly selector: string;
  readonly read: (item: unknown) => T;
}

class Expired extends Error {}

async function listOnce<T>(client: Client, request: ListRequest<T>): Promise<Listed<T>> {
  const { access, scope } = client;
  const { path, kind, selector, read } = request;
  const items: T[] = [];
  const seen = new Set<string>();
  let serverNowMs: number | null = null;
  let next: string | null = null;
  for (let page = 0; ; page += 1) {
    if (page >= MAX_PAGES || client.bytesLeft < MIN_PAGE_BYTES) throw new CheckFailure('too_large', { what: kind });
    const url = new URL(access.url);
    url.pathname = `${url.pathname.replace(/\/+$/, '')}${path}`;
    url.searchParams.set('labelSelector', selector);
    url.searchParams.set('limit', String(PAGE_SIZE));
    if (next !== null) url.searchParams.set('continue', next);
    const answer = await httpGet(scope, {
      url,
      tls: { ca: access.ca },
      headers: { accept: 'application/json', authorization: `Bearer ${access.token}` },
      maxBodyBytes: Math.min(MAX_PAGE_BYTES, client.bytesLeft),
      begins: (start) => beginsLikeList(start, kind),
    });
    client.bytesLeft -= answer.body.length;
    if (answer.status === 401) throw new CheckFailure('auth_failed');
    if (answer.status === 403) throw new CheckFailure('forbidden');
    if (answer.status === 410 && next !== null) throw new Expired();
    if (answer.status !== 200) throw new CheckFailure('http_status', { status: answer.status });
    const list = readList(parseJson(answer.body, kind), kind);
    // A server that does not know `limit` is a limit of the checker, not a broken server.
    if (list.items.length > PAGE_SIZE) throw new CheckFailure('too_large', { what: 'limit' });
    for (const item of list.items) items.push(read(item));
    serverNowMs = answer.serverNowMs;
    if (list.next === null) return { items, serverNowMs };
    if (seen.has(list.next)) throw new CheckFailure('bad_response', { what: 'continue' });
    seen.add(list.next);
    next = list.next;
  }
}

/** A continue token can expire (410) between two pages: the list is read once more from the start, not more often. */
async function listAll<T>(client: Client, request: ListRequest<T>): Promise<Listed<T>> {
  for (let attempt = 0; attempt < 2; attempt += 1) {
    try {
      return await listOnce(client, request);
    } catch (error) {
      if (!(error instanceof Expired)) throw error;
    }
  }
  throw new CheckFailure('list_expired');
}

/** One kind of objects that may not be read, is too large or keeps changing leaves the others usable. */
type Reading<T> = { readonly ok: true; readonly list: Listed<T> } | { readonly ok: false; readonly failure: CheckFailure };
async function attempt<T>(work: Promise<Listed<T>>): Promise<Reading<T>> {
  try {
    return { ok: true, list: await work };
  } catch (error) {
    const failure = toFailure(error);
    if (failure.code !== 'forbidden' && failure.code !== 'too_large' && failure.code !== 'list_expired') throw failure;
    return { ok: false, failure };
  }
}

// ---- conditions ----
interface Share {
  readonly ready: number;
  readonly desired: number;
}

const levelOf = (rule: UnknownOutcome): 'failed' | 'no_data' => (rule === 'fail' ? 'failed' : 'no_data');

/** `shares`: not empty. */
function readiness(shares: readonly Share[], rules: K8sRules): Condition {
  const wanted = shares.filter((s) => s.desired > 0);
  if (wanted.length === 0) {
    return rules.scaledToZero === 'ok' ? condition('ready_replicas', 'ok') : condition('ready_replicas', levelOf(rules.scaledToZero), 'scaled_to_zero');
  }
  // Replicas over the wanted number are no credit for other deployments.
  const ready = wanted.reduce((sum, s) => sum + Math.min(s.ready, s.desired), 0);
  const desired = wanted.reduce((sum, s) => sum + s.desired, 0);
  // Whole numbers: 100 % is exactly all of them.
  const short = (rules.readyScope === 'total' ? [{ ready, desired }] : wanted).filter((s) => s.ready * 100 < rules.minReadyPct * s.desired);
  const params = { ready, desired, failing: short.length, min_ready_pct: rules.minReadyPct };
  return short.length > 0 ? condition('ready_replicas', 'failed', 'not_ready', params) : condition('ready_replicas', 'ok', null, params);
}

function restartCondition(ranges: readonly Range[], unknownPods: number, max: number, rules: K8sRules): Condition {
  const sum = ranges.reduce((s, r) => ({ lower: s.lower + r.lower, upper: s.upper + r.upper }), { lower: 0, upper: 0 });
  const judged = rules.restartScope === 'total' ? [sum] : ranges;
  const lower = judged.reduce((m, r) => Math.max(m, r.lower), 0);
  const upper = judged.reduce((m, r) => Math.max(m, r.upper), 0);
  const params = { at_least: lower, at_most: upper, max, unknown_pods: unknownPods };
  const fails = (n: number): boolean => (rules.restartsAtLimit === 'fails' ? n >= max : n > max);
  if (fails(lower)) return condition('restarts', 'failed', 'threshold', params);
  const missing = unknownPods > 0 ? unknownLevel('statuses_missing', rules.outcomes) : null;
  // Only the missing statuses can alert: the history must not hide them.
  if (missing === 'failed') return condition('restarts', missing, 'statuses_missing', params);
  if (fails(upper)) return condition('restarts', unknownLevel('history_incomplete', rules.outcomes), 'history_incomplete', params);
  if (missing !== null) return condition('restarts', missing, 'statuses_missing', params);
  return condition('restarts', 'ok', null, params);
}

const shown = (name: string, token: string): string | null => safeName(name, NAME, 253, [token]);

export async function runK8s(rawConfig: unknown, options: K8sOptions): Promise<CheckRun<K8sState>> {
  const startedAt = performance.now();
  let outcomes: OutcomeRules | null = null;
  try {
    const rules = readRules(options.rules);
    outcomes = rules.outcomes;
    const access = readAccess(options.access);
    const nowMs = intOption('nowMs', options.nowMs, 0, Number.MAX_SAFE_INTEGER);
    const config = readConfig(rawConfig, rules.restartsAtLimit);

    const [pods, deployments] = await inScope(options, async (scope) => {
      const client: Client = { scope, access, bytesLeft: MAX_RUN_BYTES };
      const path = `/namespaces/${config.namespace}`;
      const readOne = (item: unknown): Pod => readPod(item, rules.ephemeralContainers);
      return [
        await attempt(listAll(client, { path: `/api/v1${path}/pods`, kind: 'PodList', selector: config.selector, read: readOne })),
        await attempt(
          listAll(client, {
            path: `/apis/apps/v1${path}/deployments`,
            kind: 'DeploymentList',
            selector: rules.deploymentSelector ?? config.selector,
            read: readDeployment,
          }),
        ),
      ] as const;
    });
    // Nothing could be read at all: that is the answer to the whole check.
    if (!pods.ok && !deployments.ok) throw graver(pods.failure, deployments.failure, rules.outcomes);
    return judge(pods, deployments, { rules, config, nowMs, access, previous: options.previous, startedAt });
  } catch (error) {
    return failedRun(error, startedAt, outcomes);
  }
}

interface Context {
  readonly rules: K8sRules;
  readonly config: Pick<ReturnType<typeof readConfig>, 'namespace' | 'selector' | 'max_restarts_10m'>;
  readonly nowMs: number;
  readonly access: K8sAccess;
  readonly previous: unknown;
  readonly startedAt: number;
}

/** Pure. Exported for the table of all states and rules. */
export function judge(pods: Reading<Pod>, deployments: Reading<Deployment>, context: Context): CheckRun<K8sState> {
  const { rules, config, nowMs, access } = context;
  const payload: Record<string, Json> = {};
  const empty = (!pods.ok || pods.list.items.length === 0) && (!deployments.ok || deployments.list.items.length === 0);
  let state: K8sState | null = null;
  const conditions: Condition[] = [];
  const unread = (name: string, failure: CheckFailure, what: string): void =>
    void conditions.push(condition(name, unknownLevel(failure.code, rules.outcomes), failure.code, { what }));
  const nothing = (name: string): void =>
    void conditions.push(condition(name, levelOf(rules.nothingSelected), 'nothing_selected'));

  const ignored = (p: Pod): boolean =>
    (p.terminating && rules.terminatingPods === 'ignore') ||
    (p.phase === 'Succeeded' && rules.succeededPods === 'ignore') ||
    (p.phase === 'Failed' && rules.failedPods === 'ignore');
  const live = pods.ok ? pods.list.items.filter((p) => !ignored(p)) : [];
  if (deployments.ok) assertUnique(deployments.list.items);
  if (pods.ok) assertUnique(pods.list.items);

  if (!deployments.ok) unread('ready_replicas', deployments.failure, 'deployments');
  else if (empty && pods.ok) nothing('ready_replicas');
  else if (empty && !pods.ok) unread('ready_replicas', pods.failure, 'pods');
  else if (deployments.list.items.length > 0) conditions.push(readiness(deployments.list.items, rules));
  else if (rules.withoutDeployments !== 'pods') conditions.push(condition('ready_replicas', levelOf(rules.withoutDeployments), 'no_deployments'));
  // All pods are failed, finished or being deleted: nobody wanted zero of them.
  else if (live.length === 0) nothing('ready_replicas');
  else conditions.push(readiness(live.map((p) => ({ ready: p.ready ? 1 : 0, desired: 1 })), rules));
  if (deployments.ok) {
    payload.deployments = {
      total: deployments.list.items.length,
      not_ready: deployments.list.items
        .filter((d) => d.ready < d.desired)
        .slice(0, MAX_SHOWN)
        .map((d) => ({ name: shown(d.name, access.token), ready: d.ready, desired: d.desired })),
    };
  }

  // Only then no pod is what was wanted. Otherwise the pods are gone, or the selector does not find them.
  const zeroWanted = deployments.ok && deployments.list.items.length > 0 && deployments.list.items.every((d) => d.desired === 0);
  if (!pods.ok) {
    for (const name of ['restarts', 'crash_loop']) unread(name, pods.failure, 'pods');
  } else if (live.length === 0 && !zeroWanted) {
    for (const name of ['restarts', 'crash_loop']) nothing(name);
  } else {
    const containers = live.reduce((sum, p) => sum + (p.containers?.length ?? 0), 0);
    const unknown = live.filter((p) => p.containers === null).length;
    if (containers > MAX_CONTAINERS) {
      unread('restarts', new CheckFailure('too_large'), 'containers');
    } else {
      const scope = createHash('sha256').update(JSON.stringify([access.apiUrl, config.namespace, config.selector])).digest('hex');
      const tracked = trackRestarts(readState(context.previous, scope, nowMs), live, scope, nowMs, pods.list.serverNowMs);
      state = tracked.state;
      conditions.push(restartCondition([...tracked.pods.values()], unknown, config.max_restarts_10m, rules));
      payload.restarts = live
        .map((p) => ({ name: p.name, range: tracked.pods.get(p.uid) ?? { lower: 0, upper: 0 } }))
        .filter((r) => r.range.lower > 0)
        .sort((a, b) => b.range.lower - a.range.lower)
        .slice(0, MAX_SHOWN)
        .map((r) => ({ name: shown(r.name, access.token), at_least: r.range.lower, at_most: r.range.upper }));
    }

    const crashing = live.filter((p) => p.containers?.some((c) => c.crashLoop) === true);
    const crash = { pods: crashing.length, unknown_pods: unknown };
    if (crashing.length > 0) conditions.push(condition('crash_loop', 'failed', 'crash_loop', crash));
    else if (unknown > 0) conditions.push(condition('crash_loop', unknownLevel('statuses_missing', rules.outcomes), 'statuses_missing', crash));
    else conditions.push(condition('crash_loop', 'ok', null, crash));
    payload.pods = {
      total: live.length,
      ready: live.filter((p) => p.ready).length,
      oom_killed: live.filter((p) => p.containers?.some((c) => c.oomKilled) === true).length,
      crash_loop: crashing.slice(0, MAX_SHOWN).map((p) => shown(p.name, access.token)),
    };
  }
  return finishedRun(conditions, payload, context.startedAt, state);
}


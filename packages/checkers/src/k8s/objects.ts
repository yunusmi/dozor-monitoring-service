// The few fields of Kubernetes objects the check needs. Anything malformed makes the whole list unusable. Pure.
import { CheckFailure } from '../node/shared/failure.ts';
import { isRecord } from '../node/shared/result.ts';
import { textOf } from './json.ts';

export interface Container {
  readonly name: string;
  readonly restarts: number;
  readonly crashLoop: boolean;
  readonly oomKilled: boolean;
  /** Start of the running container, null when it does not run or the time is unreadable. */
  readonly runningSinceMs: number | null;
}

export interface Pod {
  readonly uid: string;
  readonly name: string;
  readonly phase: string;
  readonly ready: boolean;
  readonly terminating: boolean;
  readonly createdMs: number | null;
  /** null: the pod runs, but the statuses of its containers are not there. */
  readonly containers: readonly Container[] | null;
}

export interface Deployment {
  readonly uid: string;
  readonly name: string;
  readonly desired: number;
  readonly ready: number;
}

export interface List {
  readonly items: readonly unknown[];
  readonly next: string | null;
}

const PHASES: ReadonlySet<string> = new Set(['Pending', 'Running', 'Succeeded', 'Failed', 'Unknown']);
const MAX_CONTAINERS = 200;
const MAX_CONTINUE = 4096;

const bad = (what: string): CheckFailure => new CheckFailure('bad_response', { what });

function record(value: unknown, what: string): Readonly<Record<string, unknown>> {
  if (!isRecord(value)) throw bad(what);
  return value;
}

function text(value: unknown, what: string, max = 253): string {
  if (typeof value !== 'string' || value.length === 0 || value.length > max) throw bad(what);
  return value;
}

/** int32; a missing one is what the API server leaves out, zero. */
function count(value: unknown, what: string): number {
  if (value === undefined) return 0;
  if (typeof value !== 'number' || !Number.isInteger(value) || value < 0 || value > 0x7fffffff) throw bad(what);
  return value;
}

function required(value: unknown, what: string): number {
  if (value === undefined) throw bad(what);
  return count(value, what);
}

function timeOf(value: unknown): number | null {
  if (typeof value !== 'string' || !/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(?:\.\d{1,9})?Z$/.test(value)) return null;
  const ms = Date.parse(value);
  return Number.isFinite(ms) ? ms : null;
}

export function readList(document: unknown, kind: string): List {
  const list = record(document, 'list');
  if (list.kind !== kind) throw bad('kind');
  const metadata = record(list.metadata, 'metadata');
  const next = metadata.continue;
  if (next !== undefined && (typeof next !== 'string' || next.length > MAX_CONTINUE)) throw bad('continue');
  // Go writes an empty list as [] or as null.
  const items = list.items === null ? [] : list.items;
  if (!Array.isArray(items)) throw bad('items');
  return { items: items as readonly unknown[], next: next === undefined || next === '' ? null : textOf(next) };
}

function readContainer(value: unknown): Container {
  const status = record(value, 'containerStatus');
  const state = status.state === undefined ? {} : record(status.state, 'state');
  const last = status.lastState === undefined ? {} : record(status.lastState, 'lastState');
  const reason = (of: unknown): unknown => (isRecord(of) ? of.reason : undefined);
  return {
    name: text(status.name, 'container'),
    // Always sent, also when it is zero: a missing one is not zero.
    restarts: required(status.restartCount, 'restartCount'),
    crashLoop: reason(state.waiting) === 'CrashLoopBackOff',
    oomKilled: reason(state.terminated) === 'OOMKilled' || reason(last.terminated) === 'OOMKilled',
    runningSinceMs: isRecord(state.running) ? timeOf(state.running.startedAt) : null,
  };
}

function statuses(value: unknown): Container[] {
  if (value === undefined || value === null) return [];
  if (!Array.isArray(value) || value.length > MAX_CONTAINERS) throw bad('containerStatuses');
  return (value as readonly unknown[]).map(readContainer);
}

export function readPod(value: unknown, ephemeral: 'ignore' | 'count'): Pod {
  const pod = record(value, 'pod');
  const metadata = record(pod.metadata, 'metadata');
  const status = record(pod.status, 'status');
  const phase = text(status.phase, 'phase', 20);
  if (!PHASES.has(phase)) throw bad('phase');
  const conditions = status.conditions ?? [];
  if (!Array.isArray(conditions)) throw bad('conditions');
  const main = statuses(status.containerStatuses);
  const containers = [
    ...statuses(status.initContainerStatuses),
    ...main,
    ...(ephemeral === 'count' ? statuses(status.ephemeralContainerStatuses) : []),
  ];
  const ran = phase === 'Running' || phase === 'Unknown' || phase === 'Succeeded';
  return {
    uid: text(metadata.uid, 'uid', 128),
    name: textOf(text(metadata.name, 'name')),
    phase,
    ready: (conditions as readonly unknown[]).some((c) => isRecord(c) && c.type === 'Ready' && c.status === 'True'),
    terminating: metadata.deletionTimestamp !== undefined && metadata.deletionTimestamp !== null,
    createdMs: timeOf(metadata.creationTimestamp),
    // A pod that ran has statuses of its own containers; those of init containers do not replace them.
    containers: main.length === 0 && ran ? null : containers,
  };
}

export function readDeployment(value: unknown): Deployment {
  const deployment = record(value, 'deployment');
  const metadata = record(deployment.metadata, 'metadata');
  const spec = record(deployment.spec, 'spec');
  const status = record(deployment.status, 'status');
  // The API server fills the number of replicas in; without it nothing can be compared.
  if (spec.replicas === undefined) throw bad('replicas');
  return {
    uid: text(metadata.uid, 'uid', 128),
    name: textOf(text(metadata.name, 'name')),
    desired: count(spec.replicas, 'replicas'),
    ready: count(status.readyReplicas, 'readyReplicas'),
  };
}

/** An object seen twice would be counted twice. */
export function assertUnique(items: readonly { readonly uid: string }[]): void {
  if (new Set(items.map((item) => item.uid)).size !== items.length) throw bad('duplicate');
}

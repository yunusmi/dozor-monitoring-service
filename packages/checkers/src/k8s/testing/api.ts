// Test code only: objects written by hand after the Kubernetes API reference, and an API server that answers with them.
import type net from 'node:net';
import { http, listen, onRequest } from '../../node/shared/testing/server.ts';
import type { TestServer } from '../../node/shared/testing/server.ts';
import type { TestCertificate } from '../../node/shared/testing/x509.ts';

export const K8S_SAMPLE = {
  api_url: 'https://k8s.test',
  token: { secret: 'k8s-token' },
  ca: { secret: 'k8s-ca' },
  namespace: 'prod',
  selector: 'app=api',
  min_ready_pct: 100,
  max_restarts_10m: 3,
};
/** The sample for the fake API server at `port`. */
export const k8sConfig = (port: number, extra: object = {}): object => ({ ...K8S_SAMPLE, api_url: `https://k8s.test:${port}`, ...extra });
export const TOKEN = 'token-of-the-check';
/** Time of the fake API server. */
export const SERVER_NOW = Date.UTC(2026, 11, 1, 12, 0, 0);
const iso = (ms: number): string => new Date(ms).toISOString().replace('.000Z', 'Z');

export interface PodOptions {
  readonly uid?: string;
  readonly phase?: string;
  readonly ready?: string | null;
  readonly restarts?: readonly number[];
  readonly init?: readonly number[];
  readonly waiting?: string;
  readonly runningForMs?: number | null;
  readonly ageMs?: number;
  readonly oom?: boolean;
  readonly deleted?: boolean;
  readonly noStatuses?: boolean;
}

export function pod(name: string, o: PodOptions = {}): Record<string, unknown> {
  const status = (restartCount: number, index: number) => ({
    name: `c${index}`,
    restartCount,
    ready: o.ready !== 'False',
    state:
      o.waiting !== undefined
        ? { waiting: { reason: o.waiting, message: 'text of the server' } }
        : o.runningForMs === null
          ? {}
          : { running: { startedAt: iso(SERVER_NOW - (o.runningForMs ?? 3_600_000)) } },
    lastState: o.oom === true ? { terminated: { reason: 'OOMKilled', exitCode: 137 } } : {},
  });
  return {
    metadata: {
      uid: o.uid ?? `uid-${name}`,
      name,
      creationTimestamp: iso(SERVER_NOW - (o.ageMs ?? 86_400_000)),
      ...(o.deleted === true ? { deletionTimestamp: iso(SERVER_NOW) } : {}),
    },
    spec: {},
    status: {
      phase: o.phase ?? 'Running',
      ...(o.ready === null ? {} : { conditions: [{ type: 'Initialized', status: 'True' }, { type: 'Ready', status: o.ready ?? 'True' }] }),
      ...(o.noStatuses === true ? {} : { containerStatuses: (o.restarts ?? [0]).map(status) }),
      ...(o.init === undefined ? {} : { initContainerStatuses: o.init.map((n, i) => ({ ...status(n, i), name: `i${i}` })) }),
    },
  };
}

export function deployment(name: string, desired: unknown, ready: unknown): Record<string, unknown> {
  return { metadata: { uid: `uid-${name}`, name }, spec: { replicas: desired }, status: ready === undefined ? {} : { readyReplicas: ready } };
}

export const list = (kind: string, items: unknown, next?: string): Record<string, unknown> => ({
  kind,
  apiVersion: 'v1',
  metadata: { resourceVersion: '1', ...(next === undefined ? {} : { continue: next }) },
  items,
});

export interface Asked {
  readonly path: string;
  readonly query: URLSearchParams;
  readonly head: string;
}

export interface Api extends TestServer {
  readonly asked: Asked[];
}

export type Answer = (request: Asked, socket: net.Socket) => Buffer | string | object | null;

/** An object becomes a JSON answer with a Date header; bytes are sent as they are; null: the answer is the socket's. */
export async function api(certificate: TestCertificate, answer: Answer): Promise<Api> {
  const asked: Asked[] = [];
  const server = await listen(
    (socket) =>
      onRequest(socket, (head) => {
        const target = new URL(head.split(' ')[1] ?? '/', 'https://api');
        const request: Asked = { path: target.pathname, query: target.searchParams, head };
        asked.push(request);
        const value = answer(request, socket);
        if (value === null) return;
        const bytes = Buffer.isBuffer(value) || typeof value === 'string' ? value : http(200, JSON.stringify(value), { Date: new Date(SERVER_NOW).toUTCString() });
        socket.end(bytes);
      }),
    certificate,
  );
  return { ...server, asked };
}

export const PODS = '/api/v1/namespaces/prod/pods';
export const DEPLOYMENTS = '/apis/apps/v1/namespaces/prod/deployments';

export const answers =
  (pods: readonly unknown[], deployments: readonly unknown[]): Answer =>
  ({ path }) =>
    path === PODS ? list('PodList', pods) : list('DeploymentList', deployments);

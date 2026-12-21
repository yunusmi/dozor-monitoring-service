import { wouldCreateCycle, type DepEdge } from '@dozor/core/config';
import { ApiError } from '../../app/public';
import type { GraphData, GraphNode, GraphSource } from './source';

export interface FakeGraph extends GraphSource {
  readonly calls: string[];
  data: GraphData;
}
export interface FakeGraphOptions {
  data?: GraphData;
  /** Called before every call (name of the call); returning an error makes the call fail with it. */
  fail?: (call: string) => Error | null;
  delayMs?: number;
}

const id = (n: number): string => `${String(n).padStart(8, '0')}-0000-4000-8000-000000000000`;
export const ID = { web: id(1), gw: id(2), auth: id(3), sso: id(4), oauth: id(5), ext: id(6), gc: id(7), mail: id(8), push: id(9), pg: id(10), redis: id(11), rmq: id(12) } as const;

const node = (key: keyof typeof ID, name: string, type: string, state?: string): GraphNode => ({ id: ID[key], name, type, state });
const edge = (from: keyof typeof ID, to: keyof typeof ID, source: 'manual' | 'traffic' = 'manual', confirmed = true): DepEdge => ({ from: ID[from], to: ID[to], source, confirmed });

/** The graph of the mockup K2. */
export function sampleGraph(): GraphData {
  return {
    nodes: [
      node('web', 'checkout-web', 'http', 'ok'), node('gw', 'gateway', 'http', 'warning'), node('auth', 'auth', 'http', 'warning'), node('sso', 'sso', 'http', 'ok'), node('oauth', 'oauth', 'http', 'ok'),
      node('ext', 'external', 'http', 'warning'), node('gc', 'group-chats', 'http', 'ok'), node('mail', 'mailer', 'http', 'ok'), node('push', 'push-notifications', 'http', 'ok'),
      node('pg', 'postgresql', 'postgres', 'critical'), node('redis', 'redis', 'redis', 'ok'), node('rmq', 'rabbitmq', 'rabbitmq', 'ok'),
    ],
    edges: [
      edge('web', 'gw'), edge('gw', 'auth'), edge('gw', 'push', 'traffic', true), edge('gw', 'ext'), edge('auth', 'sso', 'traffic', true), edge('auth', 'oauth', 'traffic', true),
      edge('auth', 'pg'), edge('ext', 'gc', 'traffic', true), edge('ext', 'mail', 'traffic', true), edge('ext', 'pg', 'traffic', false), edge('push', 'rmq', 'traffic', true),
      edge('auth', 'redis', 'traffic', false), edge('gc', 'redis', 'traffic', false),
    ],
  };
}

/** Stand-in for the missing server (tests, the demo mode). */
export function createFakeGraphSource(options: FakeGraphOptions = {}): FakeGraph {
  const calls: string[] = [];
  async function enter(call: string): Promise<void> {
    calls.push(call);
    if (options.delayMs !== undefined) await new Promise((resolve) => setTimeout(resolve, options.delayMs));
    const failure = options.fail?.(call) ?? null;
    if (failure !== null) throw failure;
  }
  const fake: FakeGraph = {
    calls,
    data: options.data ?? sampleGraph(),
    async load() {
      await enter('load');
      return { nodes: fake.data.nodes.map((n) => ({ ...n })), edges: fake.data.edges.map((e) => ({ ...e })) };
    },
    async confirmEdge(from: string, to: string) {
      await enter('confirmEdge');
      // as PATCH /services/{from}/deps/{to}: a gone edge is 404; a confirmation that would close a cycle of counted edges is refused
      const found = fake.data.edges.find((e) => e.from === from && e.to === to);
      if (found === undefined) throw new ApiError({ code: 'not_found', status: 404, message: 'no such dependency' });
      if (!found.confirmed && wouldCreateCycle(fake.data.edges.filter((e) => e !== found), { from, to }) !== null) {
        throw new ApiError({ code: 'dependency_cycle', status: 409, message: 'cycle', field: 'params.to' });
      }
      fake.data = { ...fake.data, edges: fake.data.edges.map((e) => (e === found ? { ...e, confirmed: true } : e)) };
    },
  };
  return fake;
}

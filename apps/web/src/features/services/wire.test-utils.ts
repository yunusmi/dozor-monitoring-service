// Test support (T-167): the REAL ApiClient over a fetch that plays the API as @dozor/contracts describes it. Every request a source
// sends must match exactly one endpoint of the table the test brings (method, path, params, query, body, Idempotency-Key when the
// endpoint takes one) and every answer the test gives must pass that endpoint's response schema (or the error envelope): fixtures that
// drift from the contract fail here, not in production. This file does not import the contracts package (contracts-boundary.test.ts
// allows that only in *.test.ts files and features/<id>/contract.ts): the test file passes the endpoints in.
import { ApiClient } from '../../app/api/client';

/** What is needed of a zod schema: its safeParse. */
export interface WireSchema {
  safeParse(value: unknown): { readonly success: boolean };
}

/** The part of an `Endpoint` of @dozor/contracts this helper reads (structural, so both contract and API-local descriptors fit). */
export interface WireEndpoint {
  readonly id: string;
  readonly method: string;
  /** Full contract path with `{param}` placeholders: `/api/v1/services/{id}`. */
  readonly path: string;
  readonly params: WireSchema;
  readonly query: WireSchema;
  readonly body: WireSchema;
  readonly idempotent: boolean;
  readonly responses: readonly { readonly status: number; readonly schema: WireSchema | null }[];
}

/** One request as the API received it. */
export interface WireCall {
  /** Operation id of the endpoint it matched (`services.list`). */
  readonly endpoint: string;
  readonly method: string;
  /** Path relative to `/api/v1`, as sent (still URL-encoded). */
  readonly path: string;
  /** The path parameters of the endpoint, decoded. */
  readonly params: Readonly<Record<string, string>>;
  readonly query: Readonly<Record<string, string>>;
  readonly body: unknown;
  readonly idempotencyKey: string | null;
}

/** The answer of the test: a success body (status: the endpoint's primary one), or an error of the error envelope. */
export type WireReply =
  | { readonly status?: number; readonly body?: unknown }
  | { readonly status: number; readonly error: { readonly code: string; readonly message: string; readonly field?: string } };

export interface ContractServer {
  readonly api: ApiClient;
  readonly calls: WireCall[];
  /** Every way a request or a fixture broke the contract; a test expects it to stay empty. */
  readonly problems: string[];
}

const BASE = '/api/v1';

function templateOf(path: string): { regex: RegExp; names: string[] } {
  const names: string[] = [];
  const source = path
    .slice(BASE.length)
    .split('/')
    .map((part) => {
      const m = /^\{(\w+)\}$/.exec(part);
      if (m === null) return part.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
      names.push(m[1] ?? '');
      return '([^/]+)';
    })
    .join('/');
  return { regex: new RegExp(`^${source}$`), names };
}

function headerOf(init: RequestInit | undefined, name: string): string | null {
  const headers = init?.headers;
  if (headers === undefined || headers instanceof Headers || Array.isArray(headers)) return null;
  const found = Object.entries(headers).find(([k]) => k.toLowerCase() === name.toLowerCase());
  return found === undefined ? null : found[1];
}

function json(status: number, body: unknown): Response {
  return body === undefined ? new Response(null, { status }) : new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } });
}

/**
 * A client whose requests go to `answer`, checked against `endpoints` on the way in and on the way out. `errorSchema`: the error
 * envelope of the contracts (`ErrorResponse`), checked on every error reply.
 */
export function contractServer(endpoints: readonly WireEndpoint[], errorSchema: WireSchema, answer: (call: WireCall) => WireReply | Promise<WireReply>): ContractServer {
  const calls: WireCall[] = [];
  const problems: string[] = [];
  const table = endpoints.map((e) => ({ endpoint: e, ...templateOf(e.path) }));

  const fetchFn = async (input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
    const url = new URL(typeof input === 'string' ? input : input instanceof URL ? input.href : input.url, 'http://dozor.test');
    const method = (init?.method ?? 'GET').toUpperCase();
    if (!url.pathname.startsWith(`${BASE}/`)) {
      problems.push(`${method} ${url.pathname}: not under ${BASE}`);
      return json(404, { error: { code: 'not_found', message: 'no such route' } });
    }
    const path = url.pathname.slice(BASE.length);
    const matches = table.flatMap(({ endpoint, regex, names }) => {
      if (endpoint.method !== method) return [];
      const m = regex.exec(path);
      if (m === null) return [];
      const params = Object.fromEntries(names.map((n, i) => [n, decodeURIComponent(m[i + 1] ?? '')]));
      return endpoint.params.safeParse(params).success ? [{ endpoint, params }] : [];
    });
    const [match] = matches;
    if (match === undefined || matches.length > 1) {
      problems.push(`${method} ${path}: ${match === undefined ? 'no endpoint of the contract' : 'more than one endpoint'}`);
      return json(404, { error: { code: 'not_found', message: 'no such route' } });
    }
    const { endpoint, params } = match;
    const query: Record<string, string> = {};
    for (const [k, v] of url.searchParams) {
      if (k in query) problems.push(`${endpoint.id}: query ${k} repeats`);
      query[k] = v;
    }
    if (!endpoint.query.safeParse(query).success) problems.push(`${endpoint.id}: query ${JSON.stringify(query)} does not match the contract`);
    const raw = init?.body;
    let body: unknown;
    if (typeof raw === 'string') body = JSON.parse(raw);
    else if (raw !== undefined && raw !== null) problems.push(`${endpoint.id}: the body is not JSON text`);
    if (!endpoint.body.safeParse(body).success) problems.push(`${endpoint.id}: body ${JSON.stringify(body)} does not match the contract`);
    const idempotencyKey = headerOf(init, 'Idempotency-Key');
    if (endpoint.idempotent && method === 'POST' && idempotencyKey === null) problems.push(`${endpoint.id}: no Idempotency-Key`);
    const call: WireCall = { endpoint: endpoint.id, method, path, params, query, body, idempotencyKey };
    calls.push(call);

    const reply = await answer(call);
    if ('error' in reply) {
      const envelope = { error: reply.error };
      if (reply.status < 400 || !errorSchema.safeParse(envelope).success) problems.push(`${endpoint.id}: the error fixture ${JSON.stringify(envelope)} does not match the contract`);
      return json(reply.status, envelope);
    }
    const [primary] = endpoint.responses;
    const status = reply.status ?? primary?.status ?? 200;
    const spec = endpoint.responses.find((r) => r.status === status);
    if (spec === undefined) problems.push(`${endpoint.id}: ${String(status)} is not an answer of the contract`);
    else if (spec.schema === null ? reply.body !== undefined : !spec.schema.safeParse(reply.body).success) {
      problems.push(`${endpoint.id}: the fixture does not match the response schema of ${String(status)}`);
    }
    return json(status, reply.body);
  };

  let n = 0;
  const api = new ApiClient({
    baseUrl: BASE,
    csrf: { strategy: 'fetch-metadata' },
    fetch: fetchFn,
    cookies: () => '',
    newId: () => `wire-key-${String((n += 1)).padStart(4, '0')}`,
  });
  return { api, calls, problems };
}

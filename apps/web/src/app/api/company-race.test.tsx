// @vitest-environment jsdom
// The race of the T-374 review: a query of company A fires (a poll timer, a realtime refetch) after the shell switched to company B
// but before React re-rendered. With the header read from the session when the request starts, it asked with B's header and B's
// answer was cached under A's key, so going back to A showed B's data. useApi binds the client to the company of the render.
import { QueryClientProvider, useQuery } from '@tanstack/react-query';
import { cleanup, render, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { createApp, type BootResult } from '../boot';
import { AppServicesContext, useApi, useServices, useSession } from '../services';
import { FAKE_SNAPSHOT, createFakeBootstrap } from '../session/fake';
import { fixtureLoaders } from '../test/helpers';
import { ORG_HEADER, type ApiClient } from './client';
import { cancelOnCompanySwitch } from './company-switch';
import { queryKey } from './keys';

const [A, B] = FAKE_SNAPSHOT.companies.map((c) => c.id);
if (A === undefined || B === undefined) throw new Error('fixture: two companies');

const keyOf = (org: string) => queryKey({ orgId: org, envId: null }, 'incidents');

interface Call {
  /** the company of the query key that asked (sent as a query parameter by the test component) */
  key: string | null;
  /** the company the request named */
  header: string | null;
}

beforeEach(() => { localStorage.clear(); });
afterEach(cleanup);

async function setup(): Promise<{ app: BootResult; calls: Call[] }> {
  const calls: Call[] = [];
  const fetchFn: typeof fetch = (input, init) => {
    const url = new URL(typeof input === 'string' ? input : input instanceof URL ? input.href : input.url, 'http://panel.test');
    const header = (init?.headers as Record<string, string> | undefined)?.[ORG_HEADER] ?? null;
    calls.push({ key: url.searchParams.get('key'), header });
    // the API answers with the data of the company the header names
    return Promise.resolve(new Response(JSON.stringify({ org: header }), { status: 200, headers: { 'Content-Type': 'application/json' } }));
  };
  const app = await createApp({
    loaders: fixtureLoaders, strict: true, apiBase: '/api/v1', csrf: { strategy: 'none' }, timeZonePolicy: 'profile-first',
    companiesPath: '/x', bootstrap: createFakeBootstrap(), wsUrl: null, createChannel: undefined, fetch: fetchFn,
  });
  await app.services.session.load();
  app.services.session.select(A ?? '', null);
  return { app, calls };
}

/**
 * A screen with a list query, as a feature builds it: key and client from the same render. Its queryFn does not pass the signal of
 * the query (the worst case: React Query cancels a fetch whose observers moved on only when the signal was consumed), so the answer
 * of a request that did go out is written to the key that asked.
 */
function Incidents({ client }: { client: (bound: ApiClient, root: ApiClient) => ApiClient }) {
  const bound = useApi();
  const { api: root } = useServices();
  const org = useSession().company?.id ?? '';
  const api = client(bound, root);
  useQuery({ queryKey: keyOf(org), queryFn: () => api.request({ path: '/incidents', query: { key: org }, parse: (raw) => raw }) });
  return null;
}

function mount(app: BootResult, client: (bound: ApiClient, root: ApiClient) => ApiClient) {
  render(
    <QueryClientProvider client={app.queryClient}>
      <AppServicesContext value={app.services}>
        <Incidents client={client} />
      </AppServicesContext>
    </QueryClientProvider>,
  );
}

/** Switch to B and, in the same tick (before React re-renders), fire the poll of A's query. */
async function switchAndPoll(app: BootResult): Promise<void> {
  app.services.session.select(B ?? '', null);
  await app.queryClient.refetchQueries({ queryKey: keyOf(A ?? '') });
  await waitFor(() => { expect(app.queryClient.getQueryData(keyOf(B ?? ''))).toBeDefined(); });
}

describe('a poll of the company left behind, after the switch and before the re-render (T-374 review)', () => {
  it('sends nothing for A under B, caches nothing across companies, and A shows A again', async () => {
    const { app, calls } = await setup();
    const stop = cancelOnCompanySwitch(app.services.session, app.queryClient);
    mount(app, (bound) => bound);
    await waitFor(() => { expect(app.queryClient.getQueryData(keyOf(A))).toEqual({ org: A }); });
    await switchAndPoll(app);
    // no request of an A key went out with B's header; each key asked with its own company
    expect(calls.filter((c) => c.key === A && c.header !== A)).toEqual([]);
    expect(calls.filter((c) => c.key === B).every((c) => c.header === B)).toBe(true);
    expect(app.queryClient.getQueryData(keyOf(A))).toEqual({ org: A });
    expect(app.queryClient.getQueryData(keyOf(B))).toEqual({ org: B });
    // back on A: A's data, never B's
    app.services.session.select(A, null);
    await waitFor(() => { expect(app.queryClient.getQueryData(keyOf(A))).toEqual({ org: A }); });
    expect(calls.filter((c) => c.key !== c.header)).toEqual([]);
    stop();
    app.queryClient.clear();
  });

  it('control: with the header read from the session when the request starts, the race is real (what the binding prevents)', async () => {
    const { app, calls } = await setup();
    const stop = cancelOnCompanySwitch(app.services.session, app.queryClient);
    mount(app, (_bound, root) => root);
    await waitFor(() => { expect(app.queryClient.getQueryData(keyOf(A))).toEqual({ org: A }); });
    await switchAndPoll(app);
    expect(calls.some((c) => c.key === A && c.header === B)).toBe(true);
    expect(app.queryClient.getQueryData(keyOf(A))).toEqual({ org: B });
    stop();
    app.queryClient.clear();
  });
});

// @vitest-environment jsdom
// X-Dozor-Org is read when a request starts: a query of the company left behind must not ask again under the header of the new one.
import { QueryClient } from '@tanstack/react-query';
import { beforeEach, describe, expect, it } from 'vitest';
import { FAKE_SNAPSHOT, createFakeBootstrap } from '../session/fake';
import { SessionStore } from '../session/store';
import { cancelOnCompanySwitch } from './company-switch';
import { queryKey } from './keys';

const [A, B] = FAKE_SNAPSHOT.companies.map((c) => c.id);
if (A === undefined || B === undefined) throw new Error('fixture: two companies');

beforeEach(() => { localStorage.clear(); });

/** A query that stays in flight until its signal is aborted; resolves `aborted` with whether it was. */
function hanging(client: QueryClient, key: readonly unknown[]): { aborted: Promise<boolean> } {
  let report: (value: boolean) => void = () => undefined;
  const aborted = new Promise<boolean>((resolve) => { report = resolve; });
  void client
    .fetchQuery({
      queryKey: key,
      queryFn: ({ signal }) =>
        new Promise((_resolve, reject) => {
          signal.addEventListener('abort', () => { report(true); reject(new DOMException('aborted', 'AbortError')); }, { once: true });
        }),
    })
    .catch(() => undefined);
  return { aborted };
}

async function signedIn(): Promise<SessionStore> {
  const store = new SessionStore(createFakeBootstrap(), localStorage);
  await store.load();
  return store;
}

describe('cancelOnCompanySwitch', () => {
  it('the switch cancels the queries of every other company at once; the new company and keys of no company stay', async () => {
    const store = await signedIn();
    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    const stop = cancelOnCompanySwitch(store, client);
    const ofA = hanging(client, queryKey({ orgId: A, envId: null }, 'services'));
    hanging(client, queryKey({ orgId: B, envId: null }, 'services'));
    hanging(client, ['something-else']);
    store.select(B, null);
    await expect(ofA.aborted).resolves.toBe(true);
    expect(client.getQueryState(queryKey({ orgId: A, envId: null }, 'services'))?.fetchStatus).toBe('idle');
    expect(client.getQueryState(queryKey({ orgId: B, envId: null }, 'services'))?.fetchStatus).toBe('fetching');
    expect(client.getQueryState(['something-else'])?.fetchStatus).toBe('fetching');
    stop();
    client.clear();
  });

  it('a pending retry of the company left behind never runs', async () => {
    const store = await signedIn();
    const client = new QueryClient();
    cancelOnCompanySwitch(store, client);
    let runs = 0;
    const key = queryKey({ orgId: A, envId: null }, 'checks');
    void client
      .fetchQuery({
        queryKey: key,
        retry: 1,
        retryDelay: 10,
        queryFn: () => {
          runs += 1;
          return Promise.reject(new Error('5xx'));
        },
      })
      .catch(() => undefined);
    await Promise.resolve();
    expect(runs).toBe(1);
    store.select(B, null);
    await new Promise((resolve) => setTimeout(resolve, 40));
    expect(runs).toBe(1);
  });

  it('the same company again (environment change, a background reload) cancels nothing', async () => {
    const store = await signedIn();
    const client = new QueryClient();
    cancelOnCompanySwitch(store, client);
    const key = queryKey({ orgId: A, envId: null }, 'services');
    let aborted = false;
    void client.fetchQuery({ queryKey: key, queryFn: ({ signal }) => new Promise(() => { signal.addEventListener('abort', () => { aborted = true; }); }) }).catch(() => undefined);
    const env = FAKE_SNAPSHOT.companies[0]?.environments[1]?.id ?? null;
    store.select(A, env);
    await store.load();
    expect(aborted).toBe(false);
    client.clear();
  });

  it('after the unsubscribe nothing is cancelled any more', async () => {
    const store = await signedIn();
    const client = new QueryClient();
    cancelOnCompanySwitch(store, client)();
    let aborted = false;
    void client.fetchQuery({ queryKey: queryKey({ orgId: A, envId: null }, 'x'), queryFn: ({ signal }) => new Promise(() => { signal.addEventListener('abort', () => { aborted = true; }); }) }).catch(() => undefined);
    store.select(B, null);
    await Promise.resolve();
    expect(aborted).toBe(false);
    client.clear();
  });
});

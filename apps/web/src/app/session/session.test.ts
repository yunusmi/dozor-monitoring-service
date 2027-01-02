// @vitest-environment jsdom
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { MeOrgsResponse, meOrgsList } from '@dozor/contracts/me';
import { API_ASSUMPTIONS } from '../assumptions';
import { setErrorSink } from '../report';
import type { ApiClient } from '../api/client';
import { ApiError, NetworkError } from '../api/errors';
import { canAccess, canWithRole } from './access';
import { FAKE_SNAPSHOT, createFakeBootstrap } from './fake';
import { createHttpBootstrap, parseCompanies, parseUser } from './http-bootstrap';
import { SCOPE_STORAGE_KEY, SessionStore, pickScope } from './store';
import { ROLES, hasRole, type SessionSnapshot } from './types';

beforeEach(() => { localStorage.clear(); });

describe('hasRole (the server decides, unknown means no)', () => {
  it('ranks owner > admin > engineer > viewer', () => {
    expect(hasRole('owner', 'admin')).toBe(true);
    expect(hasRole('admin', 'admin')).toBe(true);
    expect(hasRole('engineer', 'admin')).toBe(false);
    expect(hasRole('viewer', 'viewer')).toBe(true);
    expect(hasRole('viewer', 'engineer')).toBe(false);
    expect(ROLES).toEqual(['viewer', 'engineer', 'admin', 'owner']);
  });

  it('a role this client does not know, an empty, a missing or a differently cased one is denied', () => {
    for (const r of ['superadmin', '', 'OWNER', 'Owner ', null, undefined]) expect(hasRole(r, 'viewer'), String(r)).toBe(false);
  });
});

describe('canAccess', () => {
  const authed = (role: string) => ({ status: 'authenticated', snapshot: FAKE_SNAPSHOT, company: { ...(FAKE_SNAPSHOT.companies[0] as never as object), role } as never, environment: null }) as const;

  it('public is open to everyone, even without a session', () => {
    expect(canAccess({ kind: 'public' }, { status: 'signed-out' })).toBe(true);
    expect(canAccess({ kind: 'public' }, { status: 'loading' })).toBe(true);
  });

  it('every other kind is closed while loading, signed out or failed', () => {
    for (const state of [{ status: 'loading' }, { status: 'signed-out' }, { status: 'error', error: 1 }] as const) {
      expect(canAccess({ kind: 'signed-in' }, state)).toBe(false);
      expect(canAccess({ kind: 'role', minRole: 'viewer' }, state)).toBe(false);
      expect(canWithRole('viewer', state)).toBe(false);
      expect(canWithRole(undefined, state)).toBe(false);
    }
  });

  it('role routes need the role in the CURRENT company; a user without a company has no role', () => {
    expect(canAccess({ kind: 'role', minRole: 'admin' }, authed('owner'))).toBe(true);
    expect(canAccess({ kind: 'role', minRole: 'admin' }, authed('engineer'))).toBe(false);
    expect(canAccess({ kind: 'role', minRole: 'admin' }, authed('whatever'))).toBe(false);
    const noCompany = { status: 'authenticated', snapshot: FAKE_SNAPSHOT, company: null, environment: null } as const;
    expect(canAccess({ kind: 'role', minRole: 'viewer' }, noCompany)).toBe(false);
    expect(canAccess({ kind: 'signed-in' }, noCompany)).toBe(true);
  });
});

describe('SessionStore', () => {
  it('starts loading, then becomes authenticated with the first company and its production environment', async () => {
    const store = new SessionStore(createFakeBootstrap(), localStorage);
    expect(store.getState().status).toBe('loading');
    await store.load();
    const state = store.getState();
    expect(state.status === 'authenticated' && state.company?.name).toBe('Acme');
    expect(state.status === 'authenticated' && state.environment?.key).toBe('production');
  });

  it('ready() resolves for waiting guards when the load finishes', async () => {
    const store = new SessionStore(createFakeBootstrap({ delayMs: 5 }), localStorage);
    const ready = store.ready();
    void store.load();
    expect((await ready).status).toBe('authenticated');
    expect((await store.ready()).status).toBe('authenticated');
  });

  it('a 401 from the bootstrap is signed-out; any other failure is an error (and can be retried)', async () => {
    const out = new SessionStore(createFakeBootstrap({ signedOut: true }), localStorage);
    await out.load();
    expect(out.getState().status).toBe('signed-out');
    const failing = new SessionStore(createFakeBootstrap({ error: new NetworkError(new Error('x')) }), localStorage);
    await failing.load();
    expect(failing.getState().status).toBe('error');
  });

  // B1: a probe that FAILED (not a 401) must not replace the panel with an error screen
  it('a failed background probe keeps the session, the page and the choice, and is reported; the first load still shows the error', async () => {
    const reported: unknown[] = [];
    const previous = setErrorSink((e) => reported.push(e));
    try {
      const fake = createFakeBootstrap();
      const store = new SessionStore(fake, localStorage);
      await store.load();
      const before = store.getState();
      fake.state.error = new NetworkError(new Error('offline'));
      await store.load();
      expect(store.getState()).toBe(before);
      expect(reported).toHaveLength(1);
      // the next probe that works carries on
      delete fake.state.error;
      await store.load();
      expect(store.getState().status).toBe('authenticated');
      // while the first load has nothing to keep: an error
      const first = new SessionStore(createFakeBootstrap({ error: new NetworkError(new Error('x')) }), localStorage);
      await first.load();
      expect(first.getState().status).toBe('error');
      // a real 401 during a probe still signs out
      fake.state.signedOut = true;
      await store.load();
      expect(store.getState().status).toBe('signed-out');
    } finally {
      setErrorSink(previous);
    }
  });

  // B2: the stored scope is shared by every tab of the browser; a probe must never move THIS tab to the choice of another one
  it('a probe keeps the company and environment of THIS tab; storage is read only by the first load', async () => {
    const tabA = new SessionStore(createFakeBootstrap(), localStorage);
    const tabB = new SessionStore(createFakeBootstrap(), localStorage);
    await tabA.load();
    await tabB.load();
    tabA.select('00000000-0000-4000-8000-0000000000a1', '00000000-0000-4000-8000-0000000000b2');
    tabB.select('00000000-0000-4000-8000-0000000000a1', '00000000-0000-4000-8000-0000000000b1');
    expect(JSON.parse(localStorage.getItem(SCOPE_STORAGE_KEY) ?? 'null')).toEqual({ companyId: '00000000-0000-4000-8000-0000000000a1', envId: '00000000-0000-4000-8000-0000000000b1' });
    await tabA.load();
    const a = tabA.getState();
    expect(a.status === 'authenticated' && a.environment?.key).toBe('staging');
    tabB.select('00000000-0000-4000-8000-0000000000a2', null);
    await tabA.load();
    const a2 = tabA.getState();
    expect(a2.status === 'authenticated' && a2.company?.id).toBe('00000000-0000-4000-8000-0000000000a1');
    expect(a2.status === 'authenticated' && a2.environment?.key).toBe('staging');
    // a tab that opens now starts from the stored choice
    const tabC = new SessionStore(createFakeBootstrap(), localStorage);
    await tabC.load();
    const c = tabC.getState();
    expect(c.status === 'authenticated' && c.company?.id).toBe('00000000-0000-4000-8000-0000000000a2');
  });

  it('with storage blocked (null) a probe keeps the choice instead of resetting it to the first company', async () => {
    const store = new SessionStore(createFakeBootstrap(), null);
    await store.load();
    store.select('00000000-0000-4000-8000-0000000000a2', null);
    await store.load();
    const state = store.getState();
    expect(state.status === 'authenticated' && state.company?.id).toBe('00000000-0000-4000-8000-0000000000a2');
  });

  it('a company that disappeared from the snapshot falls back to a valid one even though the tab was on it', async () => {
    const fake = createFakeBootstrap();
    const store = new SessionStore(fake, null);
    await store.load();
    store.select('00000000-0000-4000-8000-0000000000a2', null);
    fake.state.snapshot = { ...FAKE_SNAPSHOT, companies: FAKE_SNAPSHOT.companies.filter((c) => c.id !== '00000000-0000-4000-8000-0000000000a2') };
    await store.load();
    const state = store.getState();
    expect(state.status === 'authenticated' && state.company?.id).toBe('00000000-0000-4000-8000-0000000000a1');
  });

  it('markSignedOut drops the session at once, is idempotent, and notifies once', async () => {
    const store = new SessionStore(createFakeBootstrap(), localStorage);
    await store.load();
    const listener = vi.fn();
    store.subscribe(listener);
    store.markSignedOut();
    store.markSignedOut();
    expect(store.getState().status).toBe('signed-out');
    expect(listener).toHaveBeenCalledTimes(1);
  });

  it('a slow load that is superseded cannot overwrite a newer answer (out of order)', async () => {
    let call = 0;
    const slow = { ...FAKE_SNAPSHOT, user: { ...FAKE_SNAPSHOT.user, name: 'OLD' } };
    const fast = { ...FAKE_SNAPSHOT, user: { ...FAKE_SNAPSHOT.user, name: 'NEW' } };
    const store = new SessionStore({
      load: (signal) => {
        call += 1;
        if (call === 1) return new Promise((resolve) => { setTimeout(() => { resolve(slow); }, 20); signal.addEventListener('abort', () => { resolve(slow); }); });
        return Promise.resolve(fast);
      },
      loadOnCall: () => Promise.resolve(null),
    }, localStorage);
    const first = store.load();
    const second = store.load();
    await Promise.all([first, second]);
    const state = store.getState();
    expect(state.status === 'authenticated' && state.snapshot.user.name).toBe('NEW');
  });

  it('a load that finishes after markSignedOut does not resurrect the session', async () => {
    const store = new SessionStore(createFakeBootstrap({ delayMs: 20 }), localStorage);
    const loading = store.load();
    store.markSignedOut();
    await loading;
    expect(store.getState().status).toBe('signed-out');
  });

  it('select() switches environment and company, stores only ids, and restores them on the next load', async () => {
    const store = new SessionStore(createFakeBootstrap(), localStorage);
    await store.load();
    store.select('00000000-0000-4000-8000-0000000000a1', '00000000-0000-4000-8000-0000000000b2');
    let state = store.getState();
    expect(state.status === 'authenticated' && state.environment?.key).toBe('staging');
    expect(JSON.parse(localStorage.getItem(SCOPE_STORAGE_KEY) ?? 'null')).toEqual({ companyId: '00000000-0000-4000-8000-0000000000a1', envId: '00000000-0000-4000-8000-0000000000b2' });
    store.select('00000000-0000-4000-8000-0000000000a2', null);
    state = store.getState();
    expect(state.status === 'authenticated' && state.company?.name).toBe('Northwind Labs');
    expect(state.status === 'authenticated' && state.environment?.id).toBe('00000000-0000-4000-8000-0000000000b3');
    const again = new SessionStore(createFakeBootstrap(), localStorage);
    await again.load();
    const s2 = again.getState();
    expect(s2.status === 'authenticated' && s2.company?.id).toBe('00000000-0000-4000-8000-0000000000a2');
  });

  it('a stored scope that no longer exists (left the company) falls back to a valid one', async () => {
    localStorage.setItem(SCOPE_STORAGE_KEY, JSON.stringify({ companyId: 'gone', envId: 'gone-env' }));
    const store = new SessionStore(createFakeBootstrap(), localStorage);
    await store.load();
    const state = store.getState();
    expect(state.status === 'authenticated' && state.company?.id).toBe('00000000-0000-4000-8000-0000000000a1');
    localStorage.setItem(SCOPE_STORAGE_KEY, JSON.stringify({ companyId: '00000000-0000-4000-8000-0000000000a1', envId: 'gone-env' }));
    await store.load();
    const s2 = store.getState();
    expect(s2.status === 'authenticated' && s2.environment?.key).toBe('production');
  });

  it('garbage in storage is ignored; a blocked storage does not break select()', async () => {
    localStorage.setItem(SCOPE_STORAGE_KEY, '{"companyId":5}');
    const store = new SessionStore(createFakeBootstrap(), localStorage);
    await store.load();
    expect(store.getState().status).toBe('authenticated');
    const spy = vi.spyOn(Storage.prototype, 'setItem').mockImplementation(() => { throw new Error('blocked'); });
    try {
      store.select('00000000-0000-4000-8000-0000000000a1', '00000000-0000-4000-8000-0000000000b2');
    } finally {
      spy.mockRestore();
    }
    const state = store.getState();
    expect(state.status === 'authenticated' && state.environment?.key).toBe('staging');
  });

  it('an account without companies is authenticated with no company (onboarding), not an error', async () => {
    const empty: SessionSnapshot = { user: FAKE_SNAPSHOT.user, companies: [] };
    const store = new SessionStore(createFakeBootstrap({ snapshot: empty }), localStorage);
    await store.load();
    const state = store.getState();
    expect(state.status).toBe('authenticated');
    expect(state.status === 'authenticated' && state.company).toBeNull();
    expect(pickScope(empty, null)).toBeNull();
  });

  it('a company without environments has no current environment', () => {
    const c = FAKE_SNAPSHOT.companies[0];
    if (c === undefined) throw new Error('fixture');
    const snap: SessionSnapshot = { user: FAKE_SNAPSHOT.user, companies: [{ ...c, environments: [] }] };
    expect(pickScope(snap, null)?.environment).toBeNull();
  });

  it('the token of the session never lands in storage (only the scope ids do)', async () => {
    const store = new SessionStore(createFakeBootstrap(), localStorage);
    await store.load();
    store.select('00000000-0000-4000-8000-0000000000a1', '00000000-0000-4000-8000-0000000000b1');
    expect(Object.keys(localStorage)).toEqual([SCOPE_STORAGE_KEY]);
  });
});

describe('http bootstrap', () => {
  const me = { id: '3f2b8e0a-5c1d-4e7a-9b6f-1a2b3c4d5e6f', email: 'a@b.c', name: null, locale: 'ru', timezone: 'Europe/Moscow', mfa_enabled: false, created_at: '2026-12-01T10:00:00.000Z' };
  const companies = { items: [{ id: 'c', name: 'Acme', slug: 'acme', timezone: 'UTC', role: 'admin', environments: [{ id: 'e', key: 'production', name: 'production' }] }] };

  function clientReturning(answers: Record<string, unknown>) {
    const calls: Array<{ path: string; skip: boolean | undefined }> = [];
    const client = {
      request: <T>(options: { path: string; parse: (raw: unknown) => T; skipUnauthenticatedHandler?: boolean }): Promise<T> => {
        calls.push({ path: options.path, skip: options.skipUnauthenticatedHandler });
        const answer = answers[options.path];
        if (answer instanceof Error) return Promise.reject(answer);
        try { return Promise.resolve(options.parse(answer)); } catch (e) { return Promise.reject(e instanceof Error ? e : new Error('parse')); }
      },
    } as unknown as ApiClient;
    return { client, calls };
  }

  it('loads /me then the companies path (named by the caller) and the /me probe does not fire the global 401 handler', async () => {
    const { client, calls } = clientReturning({ '/me': me, '/x/companies': companies });
    const result = await createHttpBootstrap({ client, companiesPath: '/x/companies' }).load(new AbortController().signal);
    expect(result.user.email).toBe('a@b.c');
    expect(result.companies[0]?.role).toBe('admin');
    expect(calls).toEqual([{ path: '/me', skip: true }, { path: '/x/companies', skip: undefined }]);
  });

  it('a /me answer the contract does not accept is an error, not a half-filled session', async () => {
    const { client } = clientReturning({ '/me': { ...me, id: 42 }, '/c': companies });
    await expect(createHttpBootstrap({ client, companiesPath: '/c' }).load(new AbortController().signal)).rejects.toBeInstanceOf(ApiError);
  });

  it('a 401 on /me reaches the store as ApiError(unauthenticated)', async () => {
    const err = new ApiError({ code: 'unauthenticated', status: 401, message: 'x' });
    const { client } = clientReturning({ '/me': err });
    const store = new SessionStore(createHttpBootstrap({ client, companiesPath: '/c' }), localStorage);
    await store.load();
    expect(store.getState().status).toBe('signed-out');
  });

  it('on-call is honestly unknown while no endpoint exists', async () => {
    const { client } = clientReturning({});
    await expect(createHttpBootstrap({ client, companiesPath: '/c' }).loadOnCall('c', 'e', new AbortController().signal)).resolves.toBeNull();
  });

  it('malformed answers are errors, never half-filled sessions', () => {
    expect(() => parseUser({ id: 'u' })).toThrow(ApiError);
    expect(() => parseUser(null)).toThrow(ApiError);
    expect(() => parseUser({ ...me, name: 5 })).toThrow(ApiError);
    expect(() => parseCompanies({})).toThrow(ApiError);
    expect(() => parseCompanies({ items: [{ id: 'c' }] })).toThrow(ApiError);
    expect(() => parseCompanies({ items: [{ ...companies.items[0], role: '' }] })).toThrow(ApiError);
    expect(() => parseCompanies({ items: [{ ...companies.items[0], environments: [{ id: 'e' }] }] })).toThrow(ApiError);
    expect(parseCompanies({ items: [] })).toEqual([]);
  });

  // I8: only an explicit null means "every environment"; everything else is a limited scope (fails closed)
  it('env_scope: null is unrestricted; a list, a missing key, undefined and garbage are all limited', () => {
    const scope = (extra: Record<string, unknown>) => parseCompanies({ items: [{ ...companies.items[0], ...extra }] })[0]?.unrestrictedScope;
    expect(scope({ env_scope: null })).toBe(true);
    expect(scope({ env_scope: [] })).toBe(false);
    expect(scope({ env_scope: ['3f2b8e0a-5c1d-4e7a-9b6f-1a2b3c4d5e6f'] })).toBe(false);
    expect(scope({ env_scope: undefined })).toBe(false);
    expect(scope({ env_scope: 'all' })).toBe(false);
    expect(scope({ env_scope: 0 })).toBe(false);
    const withoutKey = Object.fromEntries(Object.entries({ ...companies.items[0], env_scope: null }).filter(([k]) => k !== 'env_scope'));
    expect(parseCompanies({ items: [withoutKey] })[0]?.unrestrictedScope).toBe(false);
  });

  it('canAccess and canWithRole honour the scope flag', () => {
    const c = FAKE_SNAPSHOT.companies[0];
    if (c === undefined) throw new Error('fixture');
    const state = (unrestrictedScope: boolean) => ({ status: 'authenticated', snapshot: FAKE_SNAPSHOT, company: { ...c, role: 'admin', unrestrictedScope }, environment: null }) as const;
    const access = { kind: 'role', minRole: 'admin', unrestrictedScope: true } as const;
    expect(canAccess(access, state(true))).toBe(true);
    expect(canAccess(access, state(false))).toBe(false);
    expect(canAccess({ kind: 'role', minRole: 'admin' }, state(false))).toBe(true);
    expect(canWithRole('admin', state(false), true)).toBe(false);
    expect(canWithRole('admin', state(true), true)).toBe(true);
  });

  // D2 (T-374): the companies come from GET /me/orgs, whose answer is the contract me.orgs.list
  it('reads an answer of the contract me.orgs.list: role, env_scope and the environments the member reaches', () => {
    const ORG = '0193b3a0-0000-7000-8000-00000000000a';
    const LIMITED = '0193b3a0-0000-7000-8000-00000000000b';
    const PROD = '0193b3a0-0000-7000-8000-0000000000a1';
    const STAGE = '0193b3a0-0000-7000-8000-0000000000b2';
    const answer = MeOrgsResponse.parse({
      items: [
        { id: ORG, name: 'Acme', slug: 'acme', timezone: 'Europe/Moscow', role: 'owner', env_scope: null, environments: [{ id: PROD, key: 'production', name: 'Production' }] },
        { id: LIMITED, name: 'Beta', slug: 'beta', timezone: 'UTC', role: 'viewer', env_scope: [STAGE], environments: [{ id: STAGE, key: 'staging', name: 'Staging' }] },
      ],
      truncated: false,
    });
    expect(parseCompanies(answer)).toEqual([
      { id: ORG, name: 'Acme', slug: 'acme', timezone: 'Europe/Moscow', role: 'owner', unrestrictedScope: true, environments: [{ id: PROD, key: 'production', name: 'Production' }] },
      { id: LIMITED, name: 'Beta', slug: 'beta', timezone: 'UTC', role: 'viewer', unrestrictedScope: false, environments: [{ id: STAGE, key: 'staging', name: 'Staging' }] },
    ]);
    expect(parseCompanies(MeOrgsResponse.parse({ items: [], truncated: true }))).toEqual([]);
    expect(meOrgsList.path).toBe(`/api/v1${API_ASSUMPTIONS.companiesPath}`);
    expect(meOrgsList.method).toBe('GET');
  });

  it('an unknown role string is kept as is (and then denied by hasRole)', () => {
    const parsed = parseCompanies({ items: [{ ...companies.items[0], role: 'auditor' }] });
    expect(parsed[0]?.role).toBe('auditor');
    expect(hasRole(parsed[0]?.role, 'viewer')).toBe(false);
  });
});

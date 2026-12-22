// T-382: a company that requires two-factor authentication answers 403 `mfa_required`; the app sends the person to the setup with a
// notice, keeps the session and does not loop.
import { cleanup, screen, waitFor } from '@testing-library/react';
import { useEffect } from 'react';
import { afterEach, describe, expect, it } from 'vitest';
import { ApiClient } from '../api/client';
import { defineFeature, defineMessages, useApi } from '../public';
import { renderApp, takeUnexpectedErrors } from '../test/helpers';
import { FAKE_SNAPSHOT } from './fake';
import { SECOND_FACTOR_SETUP_PATH, SecondFactorNotice, secondFactorTarget } from './second-factor';

afterEach(() => {
  cleanup();
  expect(takeUnexpectedErrors()).toEqual([]);
});

const COMPANY = FAKE_SNAPSHOT.companies[0]!.id;

function respond(status: number, body: unknown): Response {
  return new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } });
}
const refused = (): Response => respond(403, { error: { code: 'mfa_required', message: 'this company requires a second factor' } });

describe('the notice', () => {
  it('raise and clear tell the listeners once per change; the target is the setup unless it is open', () => {
    const notice = new SecondFactorNotice();
    let told = 0;
    const off = notice.subscribe(() => { told += 1; });
    notice.raise();
    notice.raise();
    expect([notice.isRaised(), told]).toEqual([true, 1]);
    notice.clear();
    notice.clear();
    expect([notice.isRaised(), told]).toEqual([false, 2]);
    off();
    notice.raise();
    expect(told).toBe(2);
    expect(secondFactorTarget('/incidents')).toBe(SECOND_FACTOR_SETUP_PATH);
    expect(secondFactorTarget(SECOND_FACTOR_SETUP_PATH)).toBeNull();
  });
});

describe('the client', () => {
  async function answer(response: () => Response): Promise<{ second: number; unauthenticated: number }> {
    const counts = { second: 0, unauthenticated: 0 };
    const client = new ApiClient({
      baseUrl: '/api/v1',
      csrf: { strategy: 'none' },
      fetch: () => Promise.resolve(response()),
      onSecondFactorRequired: () => { counts.second += 1; },
      onUnauthenticated: () => { counts.unauthenticated += 1; },
    });
    await client.request({ path: `/orgs/${COMPANY}`, parse: (raw) => raw }).catch(() => undefined);
    return counts;
  }

  it('a 403 mfa_required calls the handler and never signs out; other refusals do not call it', async () => {
    expect(await answer(refused)).toEqual({ second: 1, unauthenticated: 0 });
    expect(await answer(() => respond(403, { error: { code: 'forbidden', message: 'no' } }))).toEqual({ second: 0, unauthenticated: 0 });
    // The login step `{mfa_required: true}` is a 200 answer, not a refusal; a 401 is a lost session.
    expect(await answer(() => respond(200, { mfa_required: true, mfa_ticket: 't' }))).toEqual({ second: 0, unauthenticated: 0 });
    expect(await answer(() => respond(401, { error: { code: 'unauthenticated', message: 'no' } }))).toEqual({ second: 0, unauthenticated: 1 });
  });

  it('the answer of a session that ended meanwhile calls nothing', async () => {
    let second = 0;
    let release: (r: Response) => void = () => undefined;
    const client = new ApiClient({ baseUrl: '/api/v1', csrf: { strategy: 'none' }, fetch: () => new Promise<Response>((resolve) => { release = resolve; }), onSecondFactorRequired: () => { second += 1; } });
    const pending = client.request({ path: `/orgs/${COMPANY}`, parse: (raw) => raw }).catch(() => undefined);
    await Promise.resolve();
    client.endSession();
    release(refused());
    await pending;
    expect(second).toBe(0);
  });
});

describe('the app', () => {
  const probeMessages = defineMessages('mfaprobe', { ru: { company: 'Компания', setup: 'Настройка 2FA', calm: 'Спокойно' }, en: { company: 'Company', setup: '2FA setup', calm: 'Calm' } });
  const companyCalls = { count: 0 };

  /** A company page that reads a company route once it is shown (as any screen of a company does). */
  function CompanyProbe() {
    const api = useApi();
    useEffect(() => {
      void api.request({ path: `/orgs/${COMPANY}/members`, parse: (raw) => raw }).catch(() => undefined);
    }, [api]);
    return <h1>company page</h1>;
  }
  /** The setup page also reads the company once (as a badge of the shell would): it must not navigate again. */
  function SetupProbe() {
    const api = useApi();
    useEffect(() => {
      void api.request({ path: `/orgs/${COMPANY}/members`, parse: (raw) => raw }).catch(() => undefined);
    }, [api]);
    return <h1>setup page</h1>;
  }

  const loaders = {
    '/src/features/mfaprobe/feature.ts': () =>
      Promise.resolve({
        default: defineFeature({
          id: 'mfaprobe',
          i18n: [probeMessages],
          routes: [
            { id: 'mfaprobe.company', path: '/probe-company', access: { kind: 'role', minRole: 'viewer' }, title: probeMessages.ref('company'), component: () => Promise.resolve({ default: CompanyProbe }) },
            { id: 'mfaprobe.setup', path: SECOND_FACTOR_SETUP_PATH, access: { kind: 'signed-in' }, layout: 'shell', title: probeMessages.ref('setup'), component: () => Promise.resolve({ default: SetupProbe }) },
            { id: 'mfaprobe.calm', path: '/probe-calm', access: { kind: 'signed-in' }, layout: 'shell', title: probeMessages.ref('calm'), component: () => Promise.resolve({ default: () => <h1>calm page</h1> }) },
          ],
        }),
      }),
  };

  async function start(path: string, status: () => Response = refused) {
    companyCalls.count = 0;
    const fetchFn: typeof fetch = () => {
      companyCalls.count += 1;
      return Promise.resolve(status());
    };
    return renderApp({ path, boot: { loaders, fetch: fetchFn } });
  }

  it('a refused company page sends the person to the setup with a notice; the session stays; the setup page does not navigate again', async () => {
    const view = await start('/probe-company');
    await waitFor(() => { expect(view.app.router.state.location.pathname).toBe(SECOND_FACTOR_SETUP_PATH); });
    expect(await screen.findByText('setup page')).toBeTruthy();
    expect(await screen.findByText('Компания требует двухфакторную защиту')).toBeTruthy();
    expect(view.app.services.session.getState().status).toBe('authenticated');
    // The setup page's own company call was refused too: still there, and the history did not grow behind it.
    await waitFor(() => { expect(companyCalls.count).toBeGreaterThanOrEqual(2); });
    expect(view.app.router.state.location.pathname).toBe(SECOND_FACTOR_SETUP_PATH);
    expect(view.app.router.history.length).toBe(2);
  });

  it('leaving the setup clears the notice; a company that lets the person in shows no notice and stays', async () => {
    const view = await start('/probe-company');
    await screen.findByText('Компания требует двухфакторную защиту');
    await view.app.router.navigate({ to: '/probe-calm' });
    expect(await screen.findByText('calm page')).toBeTruthy();
    await waitFor(() => { expect(screen.queryByText('Компания требует двухфакторную защиту')).toBeNull(); });
    cleanup();
    const open = await start('/probe-company', () => respond(200, []));
    expect(await screen.findByText('company page')).toBeTruthy();
    await waitFor(() => { expect(companyCalls.count).toBeGreaterThanOrEqual(1); });
    expect(open.app.router.state.location.pathname).toBe('/probe-company');
    expect(screen.queryByText('Компания требует двухфакторную защиту')).toBeNull();
  });
});

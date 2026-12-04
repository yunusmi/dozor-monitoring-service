import { ApiError } from '../api/errors';
import { MARKER } from '../demo/marker';
import type { OnCallNow, SessionBootstrap, SessionSnapshot } from './types';

export const FAKE_SNAPSHOT: SessionSnapshot = {
  user: { id: '00000000-0000-4000-8000-0000000000c1', email: 'anna@acme.test', name: 'Аня Ковалёва', locale: 'ru', timezone: 'Europe/Moscow' },
  companies: [
    {
      id: '00000000-0000-4000-8000-0000000000a1',
      name: 'Acme',
      slug: 'acme',
      timezone: 'Europe/Moscow',
      role: 'owner',
      unrestrictedScope: true,
      environments: [
        { id: '00000000-0000-4000-8000-0000000000b1', key: 'production', name: 'production' },
        { id: '00000000-0000-4000-8000-0000000000b2', key: 'staging', name: 'staging' },
      ],
    },
    {
      id: '00000000-0000-4000-8000-0000000000a2',
      name: 'PadelApp',
      slug: 'padelapp',
      timezone: 'Europe/Berlin',
      role: 'viewer',
      unrestrictedScope: false,
      environments: [{ id: '00000000-0000-4000-8000-0000000000b3', key: 'production', name: 'production' }],
    },
  ],
};

export interface FakeBootstrapOptions {
  snapshot?: SessionSnapshot;
  onCall?: OnCallNow | null;
  /** The session does not exist (401). */
  signedOut?: boolean;
  /** Fails with this error instead. */
  error?: Error;
  /** The on-call request fails with this. */
  onCallError?: Error;
  /** Delay in ms (abortable). */
  delayMs?: number;
}

export interface FakeBootstrap extends SessionBootstrap {
  /** The build check's marker (build/demo-guard.ts): it is in every bundle that contains a fake session, because the object carries it. */
  readonly marker: string;
  loads: number;
  /** What the next load answers; tests change it to play a sign-in, a sign-out or another account. */
  state: FakeBootstrapOptions;
}

function wait(ms: number, signal: AbortSignal): Promise<void> {
  if (ms <= 0) return Promise.resolve();
  return new Promise((resolve, reject) => {
    const timer = setTimeout(resolve, ms);
    signal.addEventListener('abort', () => { clearTimeout(timer); reject(new DOMException('aborted', 'AbortError')); }, { once: true });
  });
}

/** Stand-in for the API that does not exist yet: tests, previews and screenshots. */
export function createFakeBootstrap(options: FakeBootstrapOptions = {}): FakeBootstrap {
  const fake: FakeBootstrap = {
    marker: MARKER,
    loads: 0,
    state: { ...options },
    async load(signal) {
      fake.loads += 1;
      const state = fake.state;
      await wait(state.delayMs ?? 0, signal);
      if (state.error) throw state.error;
      if (state.signedOut === true) throw new ApiError({ code: 'unauthenticated', status: 401, message: 'no session' });
      return state.snapshot ?? FAKE_SNAPSHOT;
    },
    loadOnCall() {
      if (fake.state.onCallError) return Promise.reject(fake.state.onCallError);
      const onCall = fake.state.onCall;
      return Promise.resolve(onCall === undefined ? { name: 'Аня Ковалёва', until: '2026-12-04T07:00:00Z' } : onCall);
    },
  };
  return fake;
}

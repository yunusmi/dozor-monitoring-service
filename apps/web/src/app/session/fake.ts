import { ApiError } from '../api/errors';
import type { OnCallNow, SessionBootstrap, SessionSnapshot } from './types';

export const FAKE_SNAPSHOT: SessionSnapshot = {
  user: { id: 'u-1', email: 'anna@acme.test', name: 'Аня Ковалёва', locale: 'ru', timezone: 'Europe/Moscow' },
  companies: [
    {
      id: 'c-acme',
      name: 'Acme',
      slug: 'acme',
      timezone: 'Europe/Moscow',
      role: 'owner',
      environments: [
        { id: 'e-prod', key: 'production', name: 'production' },
        { id: 'e-stage', key: 'staging', name: 'staging' },
      ],
    },
    {
      id: 'c-padel',
      name: 'PadelApp',
      slug: 'padelapp',
      timezone: 'Europe/Berlin',
      role: 'viewer',
      environments: [{ id: 'e-padel-prod', key: 'production', name: 'production' }],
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
  /** Delay in ms (abortable). */
  delayMs?: number;
}

export interface FakeBootstrap extends SessionBootstrap {
  loads: number;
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
    loads: 0,
    async load(signal) {
      fake.loads += 1;
      await wait(options.delayMs ?? 0, signal);
      if (options.error) throw options.error;
      if (options.signedOut === true) throw new ApiError({ code: 'unauthenticated', status: 401, message: 'no session' });
      return options.snapshot ?? FAKE_SNAPSHOT;
    },
    loadOnCall() {
      return Promise.resolve(options.onCall === undefined ? { name: 'Аня Ковалёва', until: '2026-12-04T07:00:00Z' } : options.onCall);
    },
  };
  return fake;
}

import { configure, render, type RenderResult } from '@testing-library/react';
import { StrictMode } from 'react';
import { createMemoryHistory } from '@tanstack/react-router';
import { createApp, type BootOptions, type BootResult } from '../boot';
import type { ModuleLoaders } from '../features/registry';
import { setErrorSink } from '../report';
import { createFakeBootstrap, FAKE_SNAPSHOT, type FakeBootstrap, type FakeBootstrapOptions } from '../session/fake';
import type { SessionCompany, SessionSnapshot } from '../session/types';

// Every web test of the app imports this file: one async wait timeout instead of testing-library's 1 s (and per-file workarounds),
// so findBy*/waitFor do not fail on a loaded machine (the suites share it with many agents).
configure({ asyncUtilTimeout: 5000 });

/** Errors that the app survived (a throwing badge of the flaky fixture, a failed feature): collected, not thrown into the test runner. */
export const reportedErrors: unknown[] = [];
setErrorSink((e) => { reportedErrors.push(e); });

/** What the `flaky` fixture feature throws on purpose; everything else that was reported is a finding. */
const EXPECTED_ERRORS = ['badge exploded', 'icon exploded'];

/** Reported errors that nobody expected, and forget all of them. Call it in `afterEach` and expect `[]`: a survived error is still an error. */
export function takeUnexpectedErrors(): unknown[] {
  return reportedErrors.splice(0).filter((e) => !(e instanceof Error && EXPECTED_ERRORS.includes(e.message)));
}

export const fixtureLoaders: ModuleLoaders = import.meta.glob('./fixtures/features/*/feature.ts');

export interface Viewport {
  set(width: number): void;
}

/** matchMedia of a window `width` px wide; `set` changes the width and notifies the listeners, like a resize. */
export function installViewport(width: number): Viewport {
  let current = width;
  // jsdom does not implement scrolling; the router restores scroll positions
  window.scrollTo = () => undefined;
  const lists = new Set<{ query: string; listeners: Set<() => void> }>();
  const matches = (query: string): boolean => {
    const m = /\(min-width:\s*(\d+)px\)/.exec(query);
    return m?.[1] !== undefined && current >= Number(m[1]);
  };
  window.matchMedia = (query: string): MediaQueryList => {
    const entry = { query, listeners: new Set<() => void>() };
    lists.add(entry);
    return {
      get matches() { return matches(query); },
      media: query,
      onchange: null,
      addEventListener: (_type: string, l: EventListenerOrEventListenerObject) => { entry.listeners.add(() => { if (typeof l === 'function') l(new Event('change')); else l.handleEvent(new Event('change')); }); },
      removeEventListener: () => { entry.listeners.clear(); },
      addListener: () => undefined,
      removeListener: () => undefined,
      dispatchEvent: () => false,
    } as MediaQueryList;
  };
  return {
    set(next) {
      current = next;
      for (const l of lists) for (const fn of l.listeners) fn();
    },
  };
}

export function snapshotWithRole(role: string, extra?: Partial<SessionCompany>): SessionSnapshot {
  const [first, ...rest] = FAKE_SNAPSHOT.companies;
  if (first === undefined) throw new Error('fixture');
  return { ...FAKE_SNAPSHOT, companies: [{ ...first, role, ...extra }, ...rest] };
}

export interface TestAppOptions {
  path?: string;
  width?: number;
  fake?: FakeBootstrapOptions;
  boot?: Partial<BootOptions>;
  /** React StrictMode (double effects), as in main.tsx. */
  strictMode?: boolean;
}

export interface TestApp extends RenderResult {
  app: BootResult;
  viewport: Viewport;
  fake: FakeBootstrap;
}

export async function renderApp(options: TestAppOptions = {}): Promise<TestApp> {
  const viewport = installViewport(options.width ?? 1440);
  const fake = createFakeBootstrap(options.fake);
  const app = await createApp({
    loaders: fixtureLoaders,
    strict: true,
    apiBase: '/api/v1',
    csrf: { strategy: 'none' },
    timeZonePolicy: 'profile-first',
    companiesPath: '/me/orgs',
    bootstrap: fake,
    wsUrl: null,
    // no cross-tab channel unless a test brings one
    createChannel: undefined,
    history: createMemoryHistory({ initialEntries: [options.path ?? '/incidents'] }),
    ...options.boot,
  });
  const result = render(options.strictMode === true ? <StrictMode>{app.element}</StrictMode> : app.element);
  return { ...result, app, viewport, fake };
}

import { act } from '@testing-library/react';
import type { ReactNode } from 'react';
import { renderApp, snapshotWithRole } from '../../app/test/helpers';
import { probe, probeLoaders } from '../search/probe.test-utils';
import { ClockProvider, type Clock } from './clock';
import { uuid } from './fake';

export const T0 = Date.parse('2026-12-03T03:15:00.000Z');
/** The environment of the fake incidents (a real id is a UUID, and the create form checks the body against the contract). */
export const ENV_ID = uuid(900);

export interface ManualClock extends Clock {
  /** Moves the time forward, firing every due timer in order (call inside act()). */
  advance(ms: number): void;
}

/** A clock that moves only when a test says so: no test waits for a real second. */
export function manualClock(start = T0): ManualClock {
  let time = start;
  const timers = new Set<{ period: number; next: number; callback: () => void }>();
  return {
    now: () => time,
    every(period, callback) {
      const timer = { period, next: time + period, callback };
      timers.add(timer);
      return () => { timers.delete(timer); };
    },
    advance(ms) {
      const target = time + ms;
      for (;;) {
        const due = [...timers].filter((t) => t.next <= target).sort((a, b) => a.next - b.next)[0];
        if (due === undefined) break;
        time = due.next;
        due.next += due.period;
        due.callback();
      }
      time = target;
    },
  };
}

export const advance = (clock: ManualClock, ms: number): void => { act(() => { clock.advance(ms); }); };

export interface Who {
  role: string;
  locale?: 'ru' | 'en';
  /** false: a member limited to some environments (env_scope is a list). Default true. */
  unrestricted?: boolean;
  /** The member's own environments do NOT include the one of the incidents. */
  otherEnv?: boolean;
}

export function mount(node: ReactNode, who: Who, clock: Clock, width = 1440) {
  probe.node = <ClockProvider clock={clock}>{node}</ClockProvider>;
  const base = snapshotWithRole(who.role, { unrestrictedScope: who.unrestricted ?? true, environments: [{ id: who.otherEnv === true ? uuid(901) : ENV_ID, key: 'production', name: 'production' }] });
  const snapshot = who.locale === undefined ? base : { ...base, user: { ...base.user, locale: who.locale } };
  return renderApp({ path: '/probe', width, fake: { snapshot }, boot: { loaders: probeLoaders } });
}

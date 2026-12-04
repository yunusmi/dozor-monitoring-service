import { createContext, useContext, useEffect, useState, type ReactNode } from 'react';

/**
 * The countdown and the "lasts N min" read time through this interface, so a test drives them with a manual clock and nothing waits
 * for real seconds. `every` calls back on a period and returns the stop function.
 */
export interface Clock {
  now(): number;
  every(ms: number, callback: () => void): () => void;
}

export const systemClock: Clock = {
  now: () => Date.now(),
  every: (ms, callback) => {
    const id = setInterval(callback, ms);
    return () => { clearInterval(id); };
  },
};

const ClockContext = createContext<Clock>(systemClock);

export function ClockProvider({ clock, children }: { clock: Clock; children: ReactNode }) {
  return <ClockContext.Provider value={clock}>{children}</ClockContext.Provider>;
}

export function useClock(): Clock {
  return useContext(ClockContext);
}

/** The current time in ms, renewed every `periodMs` (and at once when the clock changes). Only the component that calls it re-renders. */
export function useNow(periodMs: number, enabled = true): number {
  const clock = useClock();
  const [now, setNow] = useState(() => clock.now());
  useEffect(() => {
    setNow(clock.now());
    if (!enabled) return undefined;
    return clock.every(periodMs, () => { setNow(clock.now()); });
  }, [clock, periodMs, enabled]);
  return now;
}

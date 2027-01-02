import { retryDelaySeconds } from '@dozor/ui/error-page';
import { useCallback, useEffect, useRef, useState } from 'react';
import { addFailedCheck, failedChecksOf, forgetFailedChecks } from './failedChecks';

/** Seconds left until `deadline` (ms), ticking once a second; 0 once it passed. */
function useSecondsUntil(deadline: number | null): number {
  const left = (): number => (deadline === null ? 0 : Math.max(0, Math.ceil((deadline - Date.now()) / 1000)));
  const [value, setValue] = useState(left);
  useEffect(() => {
    setValue(left());
    if (deadline === null) return undefined;
    const timer = setInterval(() => { setValue(left()); }, 1000);
    return () => { clearInterval(timer); };
    // eslint-disable-next-line react-hooks/exhaustive-deps -- `left` reads only `deadline`
  }, [deadline]);
  return value;
}

/** 429: counts down from Retry-After; `ready` once the wait is over (the button turns on). */
export function useWait(seconds: number): { left: number; ready: boolean } {
  const [deadline] = useState(() => Date.now() + seconds * 1000);
  const left = useSecondsUntil(deadline);
  return { left, ready: left === 0 };
}

/**
 * 503 and maintenance: the page checks by itself every 10 s, and every 30 s after five failures (ERRORS.md). `check` runs the attempt;
 * the page goes away when it succeeds (the caller renders something else), so every attempt that finds the page still here counts as a
 * failure. "Check now" runs one at once and starts the wait again. `key` (the address) keeps the count across mounts of the page;
 * without it the count lives as long as this component.
 */
export function useAutoRetry(check: () => void, enabled = true, key?: string): { left: number; checkNow: () => void } {
  const own = useRef<string | null>(null);
  own.current ??= `own:${String(Math.random())}`;
  const id = key ?? own.current;
  useEffect(() => () => { if (key === undefined && own.current !== null) forgetFailedChecks(own.current); }, [key]);
  const [deadline, setDeadline] = useState<number | null>(() => (enabled ? Date.now() + retryDelaySeconds(failedChecksOf(id)) * 1000 : null));
  const left = useSecondsUntil(deadline);
  const latest = useRef(check);
  latest.current = check;

  const attempt = useCallback(() => {
    const failures = addFailedCheck(id);
    setDeadline(Date.now() + retryDelaySeconds(failures) * 1000);
    latest.current();
  }, [id]);

  useEffect(() => {
    if (enabled && deadline !== null && left === 0 && Date.now() >= deadline) attempt();
  }, [enabled, deadline, left, attempt]);

  return { left, checkNow: attempt };
}

/** Runs `onOnline` when the browser gets its network back (the offline page opens by itself). */
export function useOnOnline(onOnline: () => void): void {
  const latest = useRef(onOnline);
  latest.current = onOnline;
  useEffect(() => {
    const handler = (): void => { latest.current(); };
    window.addEventListener('online', handler);
    return () => { window.removeEventListener('online', handler); };
  }, []);
}

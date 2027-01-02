/**
 * Failed automatic checks of the 503 and maintenance pages, per address. Not state of the page: a failed check of the router
 * (router.invalidate) turns the errored match pending and back, so the page mounts anew after every attempt and would start from zero
 * each time, never reaching the 30 s of ERRORS.md. Forgotten once the address loads without an error (the router calls
 * forgetFailedChecks) or the page is reloaded. A module of its own, with no imports: the router reads it in the first load.
 */
const failedChecks = new Map<string, number>();

export function failedChecksOf(key: string): number {
  return failedChecks.get(key) ?? 0;
}

/** One more failed check at `key`; returns the new count. */
export function addFailedCheck(key: string): number {
  const count = failedChecksOf(key) + 1;
  failedChecks.set(key, count);
  return count;
}

/** The address loaded without an error (or the page that counted is gone for good): its next outage starts from 10 s again. */
export function forgetFailedChecks(key: string): void {
  failedChecks.delete(key);
}

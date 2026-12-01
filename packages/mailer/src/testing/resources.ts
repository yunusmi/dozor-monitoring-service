// Test-only: what the process still holds open. A send must leave no socket, no timer and no scheduled work behind.
import { turns } from './scripted-smtp.ts';

export interface Counts {
  readonly sockets: number;
  readonly timers: number;
  readonly immediates: number;
}

export function activeCounts(): Counts {
  const info = process.getActiveResourcesInfo();
  return {
    sockets: info.filter((name) => name === 'TCPSocketWrap' || name === 'TLSWRAP').length,
    timers: info.filter((name) => name === 'Timeout').length,
    immediates: info.filter((name) => name === 'Immediate').length,
  };
}

/**
 * The counts are those of the whole process (the fake server, the test runner), so something foreign may be in them for a moment.
 * This waits some turns of the event loop, far less than any timer of a send lasts, until nothing more is open than before.
 */
export async function countsBackTo(before: Counts): Promise<Counts> {
  for (let i = 0; i < 50; i++) {
    const now = activeCounts();
    if (now.sockets <= before.sockets && now.timers <= before.timers) return now;
    await turns(1);
  }
  return activeCounts();
}

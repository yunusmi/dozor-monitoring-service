// Test-only: what the process still holds open. A send must leave no socket and no timer behind.
export interface Counts {
  readonly sockets: number;
  readonly timers: number;
}

export function activeCounts(): Counts {
  const info = process.getActiveResourcesInfo();
  return {
    sockets: info.filter((name) => name === 'TCPSocketWrap' || name === 'TLSWRAP').length,
    timers: info.filter((name) => name === 'Timeout').length,
  };
}

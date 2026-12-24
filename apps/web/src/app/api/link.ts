import { useSyncExternalStore } from 'react';
import type { LinkState } from './realtime';

// The live link of this tab for React (T-483, the live favicon). RealtimeConnector (App.tsx) writes it from `onLink` of startRealtime,
// which already covers the tabs without a socket (the leader tells them over the channel). One per page, like the connection.
let current: LinkState = 'unknown';
const listeners = new Set<() => void>();

export function setLinkState(next: LinkState): void {
  if (next === current) return;
  current = next;
  for (const listener of [...listeners]) listener();
}

function subscribe(listener: () => void): () => void {
  listeners.add(listener);
  return () => { listeners.delete(listener); };
}

export function useLinkState(): LinkState {
  return useSyncExternalStore(subscribe, () => current, () => 'unknown');
}

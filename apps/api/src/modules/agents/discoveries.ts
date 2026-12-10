// What an agent found in its networks (discover.result, T-252), as it is stored: one list per agent, replaced as a whole by each report.
// protocol.ts already left out the items the contract refuses; here the host is put in lower case, an item whose host is not an address or a
// name (letters, digits, `.`, `-`, `:`, `%`, `_`) is left out too, repeats are merged and the list is ordered. Never more than 1000.
import { MAX_AGENT_DISCOVERIES } from '@dozor/contracts/agents';
import { SERVICE_TYPES } from '@dozor/contracts/common';

export type DiscoveryKind = (typeof SERVICE_TYPES)[number];

export interface Discovery {
  readonly kind: DiscoveryKind;
  readonly host: string;
  readonly port: number;
}

/** The same rule as CHECK agent_discoveries_host_check (migration 0003-96). */
const HOST = /^[0-9a-z._:%-]{1,253}$/;
const KINDS: ReadonlySet<string> = new Set(SERVICE_TYPES);

const isKind = (kind: string): kind is DiscoveryKind => KINDS.has(kind);

/** The list to store and how many items were left out. Pure; the input is what the contract DiscoveredItem let through. */
export function discoveriesOf(items: readonly { readonly kind: string; readonly host: string; readonly port: number }[]): {
  readonly items: Discovery[];
  readonly dropped: number;
} {
  const kept = new Map<string, Discovery>();
  let dropped = 0;
  for (const item of items) {
    const host = item.host.trim().toLowerCase();
    const { kind, port } = item;
    if (!isKind(kind) || !HOST.test(host) || !Number.isInteger(port) || port < 1 || port > 65535) {
      dropped += 1;
      continue;
    }
    const key = `${kind}\u0000${host}\u0000${port}`;
    if (kept.has(key) || kept.size >= MAX_AGENT_DISCOVERIES) {
      dropped += 1;
      continue;
    }
    kept.set(key, { kind, host, port });
  }
  const list = [...kept.values()].sort((a, b) => (a.host < b.host ? -1 : a.host > b.host ? 1 : a.port - b.port || (a.kind < b.kind ? -1 : a.kind > b.kind ? 1 : 0)));
  return { items: list, dropped };
}

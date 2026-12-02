import { brokenColumn, cmp, SPEAKING } from './types.ts';
import type { Incident } from './types.ts';

// Either the dependency graph (service -> services it depends on), or a root already resolved by the caller.
export type DependencyInput =
  | { readonly kind: 'graph'; readonly dependsOn: ReadonlyMap<string, readonly string[]> }
  | { readonly kind: 'resolved'; readonly rootIncidentId: string | null };

const RANK: Readonly<Record<string, number>> = { warning: 1, critical: 2 };

// Whether `root` carries the alarm of `own` (group_first_absorb_own): somebody is being paged by it and will be paged
// further - triggered, not muted (`rootMuted`: the label, or a window that mutes it), not absorbed itself, its timer armed
// (its plan goes on) and not only waiting (escalationWaits: a window, a deleted check or missing data muted by a parameter),
// and at least as severe. Anything else and the own incident speaks for itself.
export function carriesFor(root: Incident | null, own: Incident, rootMuted: boolean): boolean {
  return (
    root !== null &&
    root.status === 'triggered' &&
    !rootMuted &&
    !root.maintenance &&
    root.groupedInto === null &&
    root.escalateAt !== null &&
    root.escalationWaits === null &&
    (RANK[root.severity] ?? 0) >= (RANK[own.severity] ?? 3)
  );
}

// Services reachable through "depends on" edges, excluding the start. Safe on cycles. A service is expanded
// further only if `expand` allows it (used to stop at healthy services).
export function transitiveDependencies(
  dependsOn: ReadonlyMap<string, readonly string[]>,
  serviceId: string,
  expand: (service: string) => boolean = () => true,
): ReadonlySet<string> {
  const seen = new Set<string>();
  const stack = [...(dependsOn.get(serviceId) ?? [])];
  while (stack.length > 0) {
    const next = stack.pop();
    if (next === undefined || seen.has(next)) continue;
    seen.add(next);
    if (expand(next)) stack.push(...(dependsOn.get(next) ?? []));
  }
  seen.delete(serviceId);
  return seen;
}

// The incident that speaks for `i`: follows groupedInto while the target is open, stops on a cycle.
function speaker(i: Incident, open: readonly Incident[]): Incident {
  const seen = new Set([i.id]);
  let current = i;
  for (;;) {
    const next = open.find((o) => o.id === current.groupedInto);
    if (next === undefined || seen.has(next.id)) return current;
    seen.add(next.id);
    current = next;
  }
}

// The incident a new alert of `check` belongs to, or null. `open` are the open check incidents of the environment; `ownId` is
// the check's own incident, which is never its own root. `accepts` rejects candidates one by one (see groupIntoMutedRoot), so
// a rejected candidate does not hide the others.
export function findRoot(input: {
  serviceId: string;
  ownId: string | null;
  open: readonly Incident[];
  dependency: DependencyInput;
  groupThroughHealthyService: boolean;
  accepts: (root: Incident) => boolean;
}): Incident | null {
  const { serviceId, open, dependency } = input;
  const usable = (i: Incident): boolean => i.id !== input.ownId && brokenColumn(i, ...SPEAKING) === null && input.accepts(i);
  const speakers = (list: readonly Incident[]): Incident[] => [...new Set(list.map((i) => speaker(i, open)))].filter(usable);
  if (dependency.kind === 'resolved') {
    return speakers(open.filter((i) => i.id === dependency.rootIncidentId && i.id !== input.ownId))[0] ?? null;
  }
  const failed = new Set(open.map((i) => i.rootServiceId));
  const through = input.groupThroughHealthyService ? () => true : (s: string): boolean => failed.has(s);
  const reach = transitiveDependencies(dependency.dependsOn, serviceId, through);
  const candidates = speakers(open.filter((i) => i.rootServiceId !== null && reach.has(i.rootServiceId)));
  // The root cause is the most upstream failed service: one that does not depend on another candidate.
  const upstream = candidates.filter((c) => {
    const deps = transitiveDependencies(dependency.dependsOn, c.rootServiceId ?? '');
    return !candidates.some((o) => o.rootServiceId !== null && o.rootServiceId !== c.rootServiceId && deps.has(o.rootServiceId));
  });
  const pool = upstream.length > 0 ? upstream : candidates; // a cycle leaves no clear root: fall back to all
  return [...pool].sort((a, b) => a.startedAt - b.startedAt || cmp(a.id, b.id))[0] ?? null;
}

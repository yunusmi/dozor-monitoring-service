import type { DepEdge } from '@dozor/core/config';

/**
 * T-470. Keep links crossing the reader's scope, in either direction. A visible service left out by the environment
 * selector or node cap is not a hidden service. Redact before sorting: even the order must not depend on a hidden id.
 */
export function graphLinks(all: readonly DepEdge[], nodes: ReadonlySet<string>, inScope: ReadonlySet<string> | null, limit: number) {
  const edges: DepEdge[] = [];
  const hidden: { service_id: string; hidden_from: boolean; source: DepEdge['source']; confirmed: boolean }[] = [];
  for (const { from, to, source, confirmed } of all) {
    if (nodes.has(from) && nodes.has(to)) edges.push({ from, to, source, confirmed });
    else if (inScope !== null) {
      if (nodes.has(from) && !inScope.has(to)) hidden.push({ service_id: from, hidden_from: false, source, confirmed });
      if (nodes.has(to) && !inScope.has(from)) hidden.push({ service_id: to, hidden_from: true, source, confirmed });
    }
  }
  edges.sort((a, b) => a.from.localeCompare(b.from) || a.to.localeCompare(b.to));
  hidden.sort((a, b) => a.service_id.localeCompare(b.service_id) || Number(a.hidden_from) - Number(b.hidden_from)
    || a.source.localeCompare(b.source) || Number(a.confirmed) - Number(b.confirmed));
  const remaining = limit - edges.length;
  return {
    edges: edges.slice(0, limit),
    ...(remaining > 0 && hidden.length > 0 ? { hidden_edges: hidden.slice(0, remaining) } : {}),
  };
}

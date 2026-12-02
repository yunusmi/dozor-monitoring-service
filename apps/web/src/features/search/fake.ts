import type { SearchHit, SearchRequest, SearchSource } from './source';

export interface FakeSearch extends SearchSource {
  readonly calls: SearchRequest[];
}

/** Stand-in for the missing API (tests, previews): matches the query against titles, can be told to fail or to wait. */
export function createFakeSearchSource(hits: readonly SearchHit[], options: { fail?: () => Error | null; delayMs?: number } = {}): FakeSearch {
  const calls: SearchRequest[] = [];
  return {
    calls,
    async search(request) {
      calls.push(request);
      if (options.delayMs !== undefined) await new Promise((resolve) => setTimeout(resolve, options.delayMs));
      const failure = options.fail?.() ?? null;
      if (failure !== null) throw failure;
      const q = request.query.toLocaleLowerCase();
      return hits.filter((h) => h.title.toLocaleLowerCase().includes(q));
    },
  };
}

export const SAMPLE_HITS: readonly SearchHit[] = [
  { kind: 'service', id: 's-gw-prod', title: 'gateway', hint: 'production · 1 эндпоинт падает' },
  { kind: 'service', id: 's-gw-stage', title: 'gateway', hint: 'staging' },
  { kind: 'incident', id: 'INC-147', title: 'INC-147 gateway: /push-api/health → 503', hint: 'открыт' },
];

import { INCIDENT_STATUSES, SEARCH_LIMIT, type IncidentStatus, type SearchHit, type SearchRequest, type SearchSource } from './source';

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

interface DemoEnv { readonly id: string; readonly key: string; readonly name: string }

const isStatus = (s: string): s is IncidentStatus => (INCIDENT_STATUSES as readonly string[]).includes(s);

/**
 * The search of the demo (useSearchSource): it reads the demo's own fakes, the services with their checks and the incidents, so every hit
 * opens a page of the demo that shows the same thing. The words of the hits come from that data, as the API sends them.
 */
export function createDemoSearchSource(envs: readonly DemoEnv[]): SearchSource {
  return {
    async search({ query, envId, signal }) {
      const [{ loadDemoServices }, { loadDemoIncidents }] = await Promise.all([import('../services/useSource'), import('../incidents/useSource')]);
      const [services, incidents] = await Promise.all([loadDemoServices(envs), loadDemoIncidents()]);
      const q = query.trim().toLocaleLowerCase();
      const has = (text: string): boolean => text.toLocaleLowerCase().includes(q);
      const envName = (id: string | null | undefined): string | null => envs.find((e) => e.id === id)?.name ?? null;
      const scope = envName(envId);
      const rows = await services.list(envId, signal);
      const hits: SearchHit[] = rows.filter((s) => has(s.name)).map((s) => ({ kind: 'service', id: s.id, title: s.name, hint: scope, serviceId: null, envId }));
      for (const s of rows) {
        for (const c of await services.checks(s.id, envId, signal)) {
          const title = c.http === null ? `${s.name} · ${c.kind}` : `${c.http.method} ${c.http.path}`;
          if (has(title) || has(s.name)) hits.push({ kind: 'check', id: c.id, title, hint: [s.name, scope].filter((p) => p !== null).join(' · '), serviceId: s.id, envId });
        }
      }
      const page = await incidents.list({ view: 'all', envId, assignee: null, from: null, cursor: null, signal });
      for (const i of page.items) {
        const title = `INC-${String(i.number)} ${i.title}`;
        if (has(title)) hits.push({ kind: 'incident', id: i.id, title, hint: envName(i.env_id), status: isStatus(i.status) ? i.status : null, envId: i.env_id });
      }
      return hits.slice(0, SEARCH_LIMIT);
    },
  };
}

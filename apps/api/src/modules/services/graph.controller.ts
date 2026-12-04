// The dependency graph (K2) and the overview read model of the web A1. Registered before ServicesController, so that
// `/services/graph` is routed here and not taken for the id of a service.
import { Controller } from '@nestjs/common';
import { servicesGraph } from '@dozor/contracts/services';
import { ApiError, Ctx, type RequestContext, Route } from '../../app/index.ts';
import { listScope, tenantOf } from './access.ts';
import { overviewGet } from './descriptors.ts';
import { envsByService, MAX_OVERVIEW_INCIDENTS, openIncidents, serviceFigures, stateOf, uptimeOf } from './overview.ts';
import { companyEnvIds, loadEdges, loadServices, serviceIdsIn, type StoredService } from './store.ts';

const MAX_NODES = 1000;
const MAX_EDGES = 5000;

const byName = (a: StoredService, b: StoredService): number => (a.name < b.name ? -1 : a.name > b.name ? 1 : a.id < b.id ? -1 : 1);

@Controller()
export class GraphController {
  /**
   * `view` of core (T-144 decision, Q-57/Q-58 open): a member limited to some environments is refused centrally. The edges are never
   * filtered by a scope (Q-58); with `env`, the nodes are the services of that environment and the edges between them.
   */
  @Route(servicesGraph)
  async graph(@Ctx() ctx: RequestContext<typeof servicesGraph>): Promise<unknown> {
    const tenant = tenantOf(ctx);
    const env = ctx.query.env?.toLowerCase();
    if (env !== undefined && !(await companyEnvIds(tenant)).includes(env)) throw new ApiError('not_found', 'no such environment');
    const ids = env === undefined ? undefined : await serviceIdsIn(tenant, [env]);
    const services = (await loadServices(tenant, ids)).sort(byName).slice(0, MAX_NODES);
    const nodes = new Set(services.map((s) => s.id));
    const edges = (await loadEdges(tenant))
      .filter((edge) => nodes.has(edge.from) && nodes.has(edge.to))
      .sort((a, b) => (a.from === b.from ? (a.to < b.to ? -1 : 1) : a.from < b.from ? -1 : 1))
      .slice(0, MAX_EDGES);
    return {
      nodes: services.map((s) => ({ id: s.id, name: s.name, type: s.type })),
      edges: edges.map((edge) => ({ from: edge.from, to: edge.to, source: edge.source, confirmed: edge.confirmed })),
    };
  }

  /**
   * GET /overview?env= (T-038 A1). Services of the environments in view (the asked one, else every one in scope), each with only the
   * environments in view; state, uptime (30 days), p95 (24 hours) and open incidents from those environments only.
   */
  @Route(overviewGet)
  async overview(@Ctx() ctx: RequestContext<typeof overviewGet>): Promise<unknown> {
    const tenant = tenantOf(ctx);
    const envIds = await companyEnvIds(tenant);
    const scope = listScope(ctx, envIds);
    const member = ctx.member;
    if (member === null) throw new ApiError('forbidden', 'not a member of the company');
    const inView = scope ?? envIds;
    const env = ctx.query.env?.toLowerCase();
    // An environment outside the scope is answered like one that does not exist.
    if (env !== undefined && !inView.includes(env)) throw new ApiError('not_found', 'no such environment');
    const shown = env === undefined ? inView : [env];
    const all = (await loadServices(tenant, await serviceIdsIn(tenant, shown))).sort(byName);
    const services = all.slice(0, MAX_NODES);
    const figures = await serviceFigures(tenant, services.map((s) => s.id), shown, ctx.now);
    const known = envsByService(services);
    const incidents = await openIncidents(tenant, member, shown, envIds, async (ids) => {
      const missing = ids.filter((id) => !known.has(id));
      return new Map([...known, ...envsByService(await loadServices(tenant, missing))]);
    });
    const states = services.map((s) => stateOf(s.id, incidents, figures.get(s.id)));
    let counted = 0;
    let failed = 0;
    for (const f of figures.values()) {
      counted += f.counted;
      failed += f.failed;
    }
    return {
      as_of: ctx.now.toISOString(),
      env_id: env ?? null,
      // More services than one answer holds: the first MAX_NODES by name, and the client says so.
      truncated: all.length > services.length,
      services: services.map((s, index) => {
        const f = figures.get(s.id);
        return {
          id: s.id,
          name: s.name,
          type: s.type,
          state: states[index] ?? 'no_data',
          uptime: f === undefined ? null : uptimeOf(f.counted, f.failed),
          p95_ms: f?.p95 ?? null,
          env_ids: s.envs.map((e) => e.envId).filter((id) => shown.includes(id)),
        };
      }),
      open_incidents: incidents.slice(0, MAX_OVERVIEW_INCIDENTS).map((i) => ({
        id: i.id,
        number: i.number,
        service_id: i.serviceId,
        env_id: i.envId,
        severity: i.severity,
        status: i.status,
        opened_at: i.startedAt.toISOString(),
      })),
      kpis: {
        services_total: services.length,
        services_ok: states.filter((st) => st === 'ok').length,
        services_failing: states.filter((st) => st === 'warning' || st === 'critical').length,
        open_incidents: incidents.length,
        uptime: uptimeOf(counted, failed),
      },
    };
  }
}

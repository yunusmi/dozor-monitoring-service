// The dependency graph (K2) and the overview read model of the web A1. Registered before ServicesController, so that
// `/services/graph` is routed here and not taken for the id of a service.
import { Controller } from '@nestjs/common';
import { servicesGraph } from '@dozor/contracts/services';
import { ApiError, Ctx, type RequestContext, Route } from '../../app/index.ts';
import { listScope, tenantOf } from './access.ts';
import { overviewGet } from './descriptors.ts';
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
   * environments in view. State, uptime, p95 and open incidents need check results and incidents, whose tables are not on main yet
   * (T-023/T-035): until then every service is `no_data`, the figures are null and there are no incidents.
   */
  @Route(overviewGet)
  async overview(@Ctx() ctx: RequestContext<typeof overviewGet>): Promise<unknown> {
    const tenant = tenantOf(ctx);
    const envIds = await companyEnvIds(tenant);
    const scope = listScope(ctx, envIds);
    const inView = scope ?? envIds;
    const env = ctx.query.env?.toLowerCase();
    // An environment outside the scope is answered like one that does not exist.
    if (env !== undefined && !inView.includes(env)) throw new ApiError('not_found', 'no such environment');
    const shown = env === undefined ? inView : [env];
    const services = (await loadServices(tenant, await serviceIdsIn(tenant, shown))).sort(byName).slice(0, MAX_NODES);
    return {
      as_of: ctx.now.toISOString(),
      env_id: env ?? null,
      services: services.map((s) => ({
        id: s.id,
        name: s.name,
        type: s.type,
        state: 'no_data',
        uptime: null,
        p95_ms: null,
        env_ids: s.envs.map((e) => e.envId).filter((id) => shown.includes(id)),
      })),
      open_incidents: [],
      kpis: { services_total: services.length, services_ok: 0, services_failing: 0, open_incidents: 0, uptime: null },
    };
  }
}

// The dependency graph (K2). Registered before ServicesController, so that `/services/graph` is routed here and not taken for the id
// of a service. The overview of the web A1 moved to the module `overview` (T-342).
import { Controller } from '@nestjs/common';
import { servicesGraph } from '@dozor/contracts/services';
import { ApiError, Ctx, type RequestContext, Route } from '../../app/index.ts';
import { tenantOf } from './access.ts';
import { companyEnvIds, loadEdges, loadServices, serviceIdsIn, type StoredService } from './store.ts';
import { type ServiceSummary, serviceStates, subjectOf } from './summary.ts';

const MAX_NODES = 1000;
const MAX_EDGES = 5000;

const byName = (a: StoredService, b: StoredService): number => (a.name < b.name ? -1 : a.name > b.name ? 1 : a.id < b.id ? -1 : 1);

@Controller()
export class GraphController {
  /**
   * `view` of core (T-144 decision, Q-57/Q-58 open): a member limited to some environments is refused centrally. The edges are never
   * filtered by a scope (Q-58); with `env`, the nodes are the services of that environment and the edges between them.
   * T-413: every node carries its state by the rules of GET /overview, over `env` or every live environment of the company (narrowed
   * to the member's scope, should a limited member ever get here). Two statements for all nodes (no 30 days of uptime).
   */
  @Route(servicesGraph)
  async graph(@Ctx() ctx: RequestContext<typeof servicesGraph>): Promise<unknown> {
    const tenant = tenantOf(ctx);
    const env = ctx.query.env?.toLowerCase();
    const envIds = await companyEnvIds(tenant);
    if (env !== undefined && !envIds.includes(env)) throw new ApiError('not_found', 'no such environment');
    const ids = env === undefined ? undefined : await serviceIdsIn(tenant, [env]);
    const services = (await loadServices(tenant, ids)).sort(byName).slice(0, MAX_NODES);
    const nodes = new Set(services.map((s) => s.id));
    const edges = (await loadEdges(tenant))
      .filter((edge) => nodes.has(edge.from) && nodes.has(edge.to))
      .sort((a, b) => (a.from === b.from ? (a.to < b.to ? -1 : 1) : a.from < b.from ? -1 : 1))
      .slice(0, MAX_EDGES);
    // The route takes sessions only, so the caller is a member; anything else gets no state (never a made-up one).
    const subject = subjectOf(ctx);
    const shown = (env === undefined ? envIds : [env]).filter((id) => subject !== null && (subject.envScope === null || subject.envScope.includes(id)));
    const states = subject === null ? new Map<string, ServiceSummary['state']>() : await serviceStates(tenant, subject, services, shown, envIds, ctx.now);
    return {
      nodes: services.map((s) => {
        const state = states.get(s.id);
        return state === undefined ? { id: s.id, name: s.name, type: s.type } : { id: s.id, name: s.name, type: s.type, state };
      }),
      edges: edges.map((edge) => ({ from: edge.from, to: edge.to, source: edge.source, confirmed: edge.confirmed })),
    };
  }
}

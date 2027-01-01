// GET /overview?env= (A1; T-038 first, T-342 the contract and the blocks A1 still needed). Services of the environments in view (the
// asked one, else every one in scope), each with only the environments in view; state, uptime (30 days), p95 (24 hours), daily strip,
// checks and where they run; open incidents with what the banner shows; KPIs. Every figure comes from the environments shown (Q-51).
// T-553 (SV1/SV2): per service also the days left of its first certificate and the usual and slow response times (7 days), each
// one statement for every service, so the list of services needs this one request.
import { Controller } from '@nestjs/common';
import { MAX_OVERVIEW_INCIDENTS, MAX_OVERVIEW_SERVICES, overviewGet, USUAL_WINDOW_DAYS } from '@dozor/contracts/services';
import { ApiError, Ctx, type RequestContext, Route } from '../../app/index.ts';
import { listScope, tenantOf } from '../services/access.ts';
import { serviceFigures } from '../services/overview.ts';
import { DAY_PARAMS } from '../services/read-params.ts';
import { companyEnvIds, loadServices, serviceIdsIn, type StoredService } from '../services/store.ts';
import { OVERVIEW_PARAMS } from './params.ts';
import { readAgentNames, readCertificates, readCheckSummaries, readMemberNames, readMtta, readOpenIncidents, readRootServices, readServiceDays, readSloTarget, readUsualLatency } from './read.ts';
import { buildOverview, stripStart } from './shape.ts';

const DAY_MS = 24 * 60 * 60 * 1000;

const byName = (a: StoredService, b: StoredService): number => (a.name < b.name ? -1 : a.name > b.name ? 1 : a.id < b.id ? -1 : 1);

@Controller()
export class OverviewController {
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
    const shown = env === undefined ? [...inView] : [env];
    const subject = { role: member.role, envScope: member.envScope };
    const now = ctx.now;
    const params = OVERVIEW_PARAMS;

    const all = (await loadServices(tenant, await serviceIdsIn(tenant, shown))).sort(byName);
    const services = all.slice(0, MAX_OVERVIEW_SERVICES);
    const ids = services.map((s) => s.id);
    // Services by id, those in view first; services an incident or a cause names outside them are read once, together.
    const directory = new Map(services.map((s) => [s.id, s]));
    const lookUp = async (wanted: readonly string[]): Promise<void> => {
      const missing = wanted.filter((id) => !directory.has(id));
      for (const s of await loadServices(tenant, missing)) directory.set(s.id, s);
    };

    const figures = await serviceFigures(tenant, ids, shown, now);
    const incidents = await readOpenIncidents(tenant, subject, shown, envIds, async (named) => {
      await lookUp(named);
      return new Map(named.flatMap((id) => { const s = directory.get(id); return s === undefined ? [] : [[id, s.envs.map((e) => e.envId)] as const]; }));
    });
    const banner = incidents.slice(0, MAX_OVERVIEW_INCIDENTS);
    const roots = await readRootServices(tenant, [...new Set(banner.flatMap((i) => (i.groupedInto === null ? [] : [i.groupedInto])))]);
    await lookUp([...new Set([...roots.values()].map((root) => root.serviceId))]);
    const memberNames = await readMemberNames(tenant, [...new Set(banner.flatMap((i) => (i.ackedBy === null ? [] : [i.ackedBy])))]);
    const summaries = await readCheckSummaries(tenant, ids, shown);
    const agentNames = await readAgentNames(tenant, [...new Set([...summaries.values()].flatMap((s) => s.agentIds))]);
    const days = await readServiceDays(tenant, ids, shown, stripStart(now));
    const mtta = await readMtta(tenant, shown, new Date(now.getTime() - params.mttaDays * DAY_MS), subject.envScope !== null, params.mttaCountsMaintenance);
    const certificates = await readCertificates(tenant, ids, shown, new Date(now.getTime() - params.sslResultMaxAgeDays * DAY_MS));
    const sloTarget = await readSloTarget(tenant, ids);
    const latency = await readUsualLatency(tenant, ids, shown, new Date(now.getTime() - USUAL_WINDOW_DAYS * DAY_MS));

    return buildOverview({
      now,
      env: env ?? null,
      envIds: shown,
      companyEnvIds: envIds,
      subject,
      services: all,
      maxServices: MAX_OVERVIEW_SERVICES,
      figures,
      incidents,
      roots,
      causeServices: directory,
      memberNames,
      summaries,
      agentNames,
      days,
      mtta,
      certificates,
      latency,
      sloTarget,
      params,
      dayParams: DAY_PARAMS,
    });
  }
}

// GET /search?q=&env=&limit= (X6, T-393): services, incidents, checks and schedules of the company whose name or title contains the text.
// Who sees what is decided as by the list of each kind: the route is `services.view` (an `objects` action: a viewer and up, a limited
// member while one of its environments exists), every kind is asked of core again with its own action, and a limited member finds a
// service, a check or an incident only through `objectView` / the SQL of GET /incidents with its environments (archived ones grant
// nothing). Schedules belong to the whole company (`schedules.view`, reach `shown`): a limited member finds them as GET /schedules
// shows them. Nothing is written, so there is no audit entry.
import { Controller } from '@nestjs/common';
import { SEARCH_PER_KIND, type SearchHit, searchGet } from '@dozor/contracts/search';
import { type Action, can, objectView, type Subject } from '@dozor/core/config';
import { ApiError, Ctx, type RequestContext, Route } from '../../app/index.ts';
import { checkView } from '../checks/access.ts';
import { checkLabel } from '../checks/view.ts';
import { listScope, tenantOf } from '../services/access.ts';
import { loadEnvironments } from '../services/store.ts';
import { assemble, byMatch, incidentNumberOf, matchAt, needleOf, placesOf } from './match.ts';
import { type EnvFilter, type FoundIncident, readChecks, readIncidentByNumber, readIncidents, readSchedules, readServiceEnvs, readServiceNames, readServices } from './read.ts';

type HitFields = Pick<SearchHit, 'type' | 'id' | 'title' | 'env_id'> & Partial<Pick<SearchHit, 'service_id' | 'service_name' | 'number' | 'status'>>;

@Controller()
export class SearchController {
  @Route(searchGet)
  async search(@Ctx() ctx: RequestContext<typeof searchGet>): Promise<unknown> {
    const tenant = tenantOf(ctx);
    const environments = await loadEnvironments(tenant);
    const companyEnvIds = environments.map((e) => e.id);
    // The pipeline demands this call for a limited member; null for a member of every environment.
    const scope = listScope(ctx, companyEnvIds);
    const member = ctx.member;
    if (member === null) throw new ApiError('forbidden', 'not a member of the company');
    const subject: Subject = { role: member.role, envScope: member.envScope };
    const may = (action: Action): boolean => can(subject, action, { companyEnvIds });
    const envName = new Map(environments.map((e) => [e.id, e.name]));

    const needle = needleOf(ctx.query.q);
    // The contract refuses a blank text; an empty needle would match every name (strpos of '' is 1), so it is refused here too.
    if (needle === '') throw new ApiError('validation_failed', 'the text must not be blank', { field: 'query.q' });
    const limit = ctx.query.limit;
    const perKind = Math.min(SEARCH_PER_KIND, limit);
    // One row more than a kind may show: then the answer knows it was cut.
    const take = perKind + 1;
    const inView = scope ?? companyEnvIds;
    const asked = ctx.query.env?.toLowerCase() ?? null;
    // An environment the caller does not see (outside the scope, archived, unknown) finds nothing, like the list of services.
    const env = asked === null || inView.includes(asked) ? asked : null;
    const nowhere = asked !== null && env === null;
    const envFilter: EnvFilter = nowhere ? [] : env !== null ? [env] : scope;
    // An archived environment has no name here: GET /environments does not list it either.
    const hit = (f: HitFields): SearchHit => ({
      type: f.type,
      id: f.id,
      title: f.title,
      env_id: f.env_id,
      env_name: f.env_id === null ? null : (envName.get(f.env_id) ?? null),
      service_id: f.service_id ?? null,
      service_name: f.service_name ?? null,
      number: f.number ?? null,
      status: f.status ?? null,
    });
    let incomplete = false;

    // Services: one hit per environment the member sees the service in (X6 lists "gateway production" and "gateway staging").
    const services: SearchHit[] = [];
    if (may('services.view')) {
      const found = await readServices(tenant, needle, take, envFilter);
      const envsOf = await readServiceEnvs(tenant, found.map((s) => s.id));
      for (const service of found) {
        const view = objectView(subject, { kind: 'service', envIds: envsOf.get(service.id) ?? [] }, companyEnvIds);
        if (!view.visible) continue;
        for (const place of placesOf(view.envIds, env)) services.push(hit({ type: 'service', id: service.id, title: service.label, env_id: place }));
      }
    }

    // Incidents: the one whose number is typed first, then those whose title contains the text.
    const incidents: SearchHit[] = [];
    if (may('incidents.view') && !nowhere) {
      const number = incidentNumberOf(needle);
      const byNumber = number === null ? null : await readIncidentByNumber(tenant, number, scope, env);
      const { rows, windowFull } = await readIncidents(tenant, needle, take, scope, env);
      incomplete ||= windowFull;
      const list: FoundIncident[] = byNumber === null ? rows : [byNumber, ...rows.filter((i) => i.id !== byNumber.id)];
      for (const i of list) incidents.push(hit({ type: 'incident', id: i.id, title: i.title, env_id: i.envId, number: i.number, status: i.status }));
    }

    // Checks: a check has no name, its label (`GET /health`) is what the lists show and what is matched.
    const checks: SearchHit[] = [];
    if (may('checks.view') && !nowhere) {
      const { rows, windowFull } = await readChecks(tenant);
      incomplete ||= windowFull;
      const matched = rows
        .map((check) => ({ check, id: check.id, label: checkLabel(check) }))
        .filter((c) => c.label.trim() !== '' && matchAt(c.label, needle) >= 0)
        .sort(byMatch(needle));
      const serviceIds = [...new Set(matched.map((c) => c.check.serviceId))];
      const envsOf = await readServiceEnvs(tenant, serviceIds);
      const names = await readServiceNames(tenant, serviceIds);
      for (const { check, label } of matched) {
        if (checks.length >= take) break;
        const view = checkView(ctx, check.envIds, envsOf.get(check.serviceId) ?? [], companyEnvIds);
        const serviceName = names.get(check.serviceId);
        if (!view.visible || serviceName === undefined) continue;
        for (const place of placesOf(view.envIds, env)) {
          checks.push(hit({ type: 'check', id: check.id, title: label, env_id: place, service_id: check.serviceId, service_name: serviceName }));
        }
      }
    }

    // Schedules serve the whole company: the asked environment does not narrow them.
    const schedules: SearchHit[] = [];
    if (may('schedules.view')) {
      for (const s of await readSchedules(tenant, needle, take)) schedules.push(hit({ type: 'schedule', id: s.id, title: s.label, env_id: null }));
    }

    return assemble({ service: services, incident: incidents, check: checks, schedule: schedules }, perKind, limit, incomplete);
  }
}

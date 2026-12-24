import { z } from 'zod';
import {
  NONE,
  LIMITS,
  Name,
  NameNotUuid,
  MAX_URL_LENGTH,
  isBaseAddress,
  NoContent,
  Page,
  ServiceState,
  ServiceType,
  Timestamp,
  USER,
  Uuid,
  defineEndpoint,
  list,
  pageQueryShape,
  text,
  userOrToken,
} from '../common/index.ts';
import { servicesHistory } from './history.ts';
import { overviewGet } from './overview.ts';

// The read models of the service screens (T-342): the A1 overview and the S3/K6 history.
export * from './overview.ts';
export * from './history.ts';

export const MANAGED_BY = ['terraform'] as const;
export const ManagedBy = z.enum(MANAGED_BY);
/** Address of a service in an environment: `host[:port]` (a DNS name, IPv4 or bracketed IPv6) or a strict http(s) URL without credentials. Nothing else (no connection string, no other scheme) is allowed. */
export const BaseUrl = text(MAX_URL_LENGTH, 1).check(z.refine(isBaseAddress, { message: 'use host[:port] or an http(s) URL without credentials' }));

export const ServiceEnv = z.object({ env_id: Uuid, base_url: BaseUrl.nullable(), enabled: z.boolean() });
export const SERVICE_DEP_SOURCES = ['manual', 'traffic'] as const;
/** `confirmed` is false for an edge found by traffic that nobody has confirmed yet; an unconfirmed edge is not trusted for root cause (Q-39). */
export const ServiceDep = z.object({ depends_on_id: Uuid, source: z.enum(SERVICE_DEP_SOURCES), confirmed: z.boolean() });

/**
 * S2 (T-413): the state of a service over the environments shown (the asked `env`, else every one in the caller's scope), by the rules
 * of the overview: its worst open incident, else `ok` with a result with data in the last 24 hours, else `no_data`; `checks` counts its
 * checks that run in those environments. Optional: the list and the read of one service fill it.
 */
export const ServiceSummary = z.object({ state: ServiceState, checks: z.int().min(0) });

export const Service = z.object({
  id: Uuid,
  name: Name,
  type: ServiceType,
  owner_team: text(80).nullable(),
  managed_by: ManagedBy.nullable(),
  envs: list(ServiceEnv, LIMITS.environments),
  deps: list(ServiceDep, 200),
  created_at: Timestamp,
  summary: ServiceSummary.optional(),
});

export const ServiceEnvInput = z.strictObject({ env_id: Uuid, base_url: BaseUrl.nullable(), enabled: z.boolean() });
export const CreateServiceRequest = z.strictObject({
  name: NameNotUuid,
  type: ServiceType,
  owner_team: text(80, 1).nullable().optional(),
  managed_by: ManagedBy.nullable().optional(),
  envs: z.array(ServiceEnvInput).max(LIMITS.environments).optional(),
});
/** The type of a service cannot change: it is absent here and an unknown key is rejected. */
export const UpdateServiceRequest = z.strictObject({
  name: NameNotUuid.optional(),
  owner_team: text(80, 1).nullable().optional(),
  managed_by: ManagedBy.nullable().optional(),
});
export const ListServicesQuery = z.strictObject({ ...pageQueryShape, env: Uuid.optional(), type: ServiceType.optional() });

export const SetServiceEnvRequest = z.strictObject({ base_url: BaseUrl.nullable(), enabled: z.boolean() });
export const MAX_DEPS = 200;
/** `PUT /services/{id}/deps`: the array replaces the dependencies. A cycle is rejected with `dependency_cycle`. */
export const SetDepsRequest = z.array(z.strictObject({ depends_on_id: Uuid, confirmed: z.boolean().optional() })).max(MAX_DEPS);

export const GraphQuery = z.strictObject({ env: Uuid.optional() });
export const GraphNode = z.object({ id: Uuid, name: Name, type: ServiceType, state: ServiceState.optional() });
export const GraphEdge = z.object({ from: Uuid, to: Uuid, source: z.enum(SERVICE_DEP_SOURCES), confirmed: z.boolean() });
// Only the visible endpoint of a cross-scope link. Never a service identifier for the hidden side.
export const HiddenGraphEdge = GraphEdge.omit({ from: true, to: true }).extend({ service_id: Uuid, hidden_from: z.boolean() });
export const ServiceGraph = z.object({ nodes: list(GraphNode, 1000), edges: list(GraphEdge, 5000), hidden_edges: list(HiddenGraphEdge, 5000).optional() });

const IdParams = z.strictObject({ id: Uuid });
const SERVICES = userOrToken('services:write');

/** Services */
export const servicesList = defineEndpoint({ ...NONE, id: 'services.list', action: 'services.view', method: 'GET', path: '/api/v1/services', auth: SERVICES, query: ListServicesQuery, response: Page(Service), summary: 'Services' });

/** Create a service */
export const servicesCreate = defineEndpoint({ ...NONE, id: 'services.create', action: 'services.manage', minRole: 'engineer', method: 'POST', path: '/api/v1/services', auth: SERVICES, body: CreateServiceRequest, response: Service, summary: 'Create a service' });

/** Dependency graph of an environment */
export const servicesGraph = defineEndpoint({ ...NONE, id: 'services.graph', action: 'services.view', method: 'GET', path: '/api/v1/services/graph', auth: USER, query: GraphQuery, response: ServiceGraph, summary: 'Dependency graph of an environment' });

/** Service */
export const servicesGet = defineEndpoint({ ...NONE, id: 'services.get', action: 'services.view', method: 'GET', path: '/api/v1/services/{id}', auth: SERVICES, params: IdParams, response: Service, summary: 'Service' });

/** Change a service */
export const servicesUpdate = defineEndpoint({ ...NONE, id: 'services.update', action: 'services.manage', minRole: 'engineer', method: 'PATCH', path: '/api/v1/services/{id}', auth: SERVICES, params: IdParams, body: UpdateServiceRequest, response: Service, summary: 'Change a service' });

/** Delete a service */
export const servicesDelete = defineEndpoint({ ...NONE, id: 'services.delete', action: 'services.manage', minRole: 'engineer', method: 'DELETE', path: '/api/v1/services/{id}', auth: SERVICES, params: IdParams, response: NoContent, status: 204, summary: 'Delete a service' });

/** Set the address and the on/off switch of a service in an environment */
export const servicesSetEnv = defineEndpoint({
    ...NONE,
    id: 'services.setEnv', action: 'services.manage', minRole: 'engineer',
    method: 'PUT',
    path: '/api/v1/services/{id}/envs/{env}',
    auth: SERVICES,
    params: z.strictObject({ id: Uuid, env: Uuid }),
    body: SetServiceEnvRequest,
    response: ServiceEnv,
    summary: 'Set the address and the on/off switch of a service in an environment',
  });

/** Replace the dependencies of a service */
export const servicesSetDeps = defineEndpoint({ ...NONE, id: 'services.setDeps', action: 'services.manage', minRole: 'engineer', method: 'PUT', path: '/api/v1/services/{id}/deps', auth: SERVICES, params: IdParams, body: SetDepsRequest, response: list(ServiceDep, MAX_DEPS), summary: 'Replace the dependencies of a service' });

export const endpoints = [servicesList, servicesCreate, servicesGraph, servicesGet, servicesUpdate, servicesDelete, servicesSetEnv, servicesSetDeps, servicesHistory, overviewGet] as const;

// Endpoints of T-032 that @dozor/contracts does not have yet. TODO-contracts: move them to packages/contracts (environments and
// services) and drop this file; the shapes are agreed with the web (T-038 A1 overview, T-076 dependency map), the paths follow API.md.
import { z } from 'zod';
import {
  IncidentStatus,
  LIMITS,
  NONE,
  Name,
  ServiceState,
  ServiceType,
  Severity,
  Timestamp,
  USER,
  Uuid,
  defineEndpoint,
  list,
  NoContent,
  userOrToken,
} from '@dozor/contracts/common';
import { Environment } from '@dozor/contracts/environments';
import { ServiceDep } from '@dozor/contracts/services';

const IdParams = z.strictObject({ id: Uuid });

/** TODO-contracts: `PATCH /environments/{id}`, name and the on-call switch; the key never changes (it names production). */
export const UpdateEnvironmentRequest = z.strictObject({ name: Name.optional(), oncall_enabled: z.boolean().optional() });
export const environmentsUpdate = defineEndpoint({
  ...NONE,
  id: 'environments.update',
  action: 'environments.edit',
  minRole: 'admin',
  method: 'PATCH',
  path: '/api/v1/environments/{id}',
  auth: USER,
  params: IdParams,
  body: UpdateEnvironmentRequest,
  response: Environment,
  summary: 'Change an environment',
});

/**
 * TODO-contracts: `DELETE /environments/{id}` archives the environment (Q-65): it leaves every list at once, its open incidents are
 * resolved, and `POST /environments/{id}/restore` brings it back within 30 days.
 */
export const environmentsDelete = defineEndpoint({
  ...NONE,
  id: 'environments.delete',
  action: 'environments.delete',
  minRole: 'admin',
  method: 'DELETE',
  path: '/api/v1/environments/{id}',
  auth: USER,
  params: IdParams,
  response: NoContent,
  status: 204,
  summary: 'Archive an environment (restorable for 30 days)',
});
/** TODO-contracts: the archived environments of the company, newest last, each with `archived_at` and `restorable_until`. */
export const ArchivedEnvironment = Environment.extend({ archived_at: Timestamp, restorable_until: Timestamp });
export const environmentsArchived = defineEndpoint({
  ...NONE,
  id: 'environments.archived',
  action: 'view',
  method: 'GET',
  path: '/api/v1/environments/archived',
  auth: USER,
  response: list(ArchivedEnvironment, LIMITS.environments * 10),
  summary: 'Archived environments that can be restored',
});
export const environmentsRestore = defineEndpoint({
  ...NONE,
  id: 'environments.restore',
  action: 'environments.delete',
  minRole: 'admin',
  method: 'POST',
  path: '/api/v1/environments/{id}/restore',
  auth: USER,
  params: IdParams,
  response: Environment,
  status: 200,
  summary: 'Restore an archived environment within 30 days',
});

/**
 * TODO-contracts: `PATCH /services/{id}/deps/{to}` changes ONE edge (T-076): confirming an edge found by traffic, or taking the
 * confirmation back, without sending the whole list (no lost update of edges the client did not see).
 */
export const UpdateDepRequest = z.strictObject({ confirmed: z.boolean() });
export const servicesUpdateDep = defineEndpoint({
  ...NONE,
  id: 'services.updateDep',
  action: 'services.manage',
  minRole: 'engineer',
  method: 'PATCH',
  path: '/api/v1/services/{id}/deps/{to}',
  auth: userOrToken('services:write'),
  params: z.strictObject({ id: Uuid, to: Uuid }),
  body: UpdateDepRequest,
  response: ServiceDep,
  summary: 'Confirm or unconfirm one dependency of a service',
});

/** TODO-contracts: the read model of the web A1 (T-038). Values without data are null, never 0. */
export const OverviewQuery = z.strictObject({ env: Uuid.optional() });
export const OverviewService = z.object({
  id: Uuid,
  name: Name,
  type: ServiceType,
  state: ServiceState,
  /** Percent over 30 days in the environments shown; null without results. */
  uptime: z.number().min(0).max(100).nullable(),
  /** p95 latency over 24 hours in milliseconds; null without results. */
  p95_ms: z.int().min(0).nullable(),
  /** The environments of the service that the answer is about (those in scope and asked). */
  env_ids: list(Uuid, LIMITS.environments),
});
export const OverviewIncident = z.object({
  id: Uuid,
  number: z.int().min(1),
  service_id: Uuid.nullable(),
  env_id: Uuid,
  severity: Severity,
  status: IncidentStatus,
  opened_at: Timestamp,
});
export const OverviewKpis = z.object({
  services_total: z.int().min(0),
  services_ok: z.int().min(0),
  services_failing: z.int().min(0),
  open_incidents: z.int().min(0),
  uptime: z.number().min(0).max(100).nullable(),
});
export const Overview = z.object({
  as_of: Timestamp,
  /** The environment asked for; null: every environment in scope. */
  env_id: Uuid.nullable(),
  /** True when the company has more services in view than `services` holds (the first 1000 by name). */
  truncated: z.boolean(),
  services: list(OverviewService, 1000),
  open_incidents: list(OverviewIncident, 200),
  kpis: OverviewKpis,
});
export const overviewGet = defineEndpoint({
  ...NONE,
  id: 'overview.get',
  action: 'services.view',
  method: 'GET',
  path: '/api/v1/overview',
  auth: USER,
  query: OverviewQuery,
  response: Overview,
  summary: 'Overview of the services of an environment',
});

// Endpoints of T-032 that @dozor/contracts does not have yet. TODO-contracts: move them to packages/contracts (environments and
// services) and drop this file; the shapes are agreed with the web (T-076 dependency map), the paths follow API.md. The A1 overview
// moved to @dozor/contracts/services (T-342).
import { z } from 'zod';
import { LIMITS, NONE, Name, Timestamp, USER, Uuid, defineEndpoint, list, NoContent, userOrToken } from '@dozor/contracts/common';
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

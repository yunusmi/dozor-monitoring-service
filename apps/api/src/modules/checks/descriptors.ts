// Endpoints of T-166 that @dozor/contracts does not have yet, or has in a form the API cannot serve. TODO-contracts: move them to
// packages/contracts/src/checks and drop this file. Every change against the contract is additive (an optional field, a new path).
import { z } from 'zod';
import { Check, TestCheckResponse, TimeoutMs, checkVariants } from '@dozor/contracts/checks';
import { NONE, Name, RunFrom, USER, Uuid, defineEndpoint, list, text, userOrToken } from '@dozor/contracts/common';

const CheckIdParams = z.strictObject({ id: Uuid });

/**
 * TODO-contracts: `POST /checks/test` of the contract has no service. An HTTP check is `base_url` of its service in `env_id` + `path`
 * (DATA_MODEL), so the API cannot run one without knowing the service: `service_id` is added (optional, required for `http` and for
 * the stored environments of the service in canChange). `timeout_ms` is optional too (the contract default, 5000 ms, when absent;
 * at most TEST_MAX_TIMEOUT_MS, see probe.ts).
 */
export const TestCheckRequestWithService = checkVariants(
  'req',
  { env_id: Uuid, run_from: RunFrom, service_id: Uuid.optional(), timeout_ms: TimeoutMs.optional() },
  { env_id: Uuid, service_id: Uuid.optional() },
);

export const checksTestWithService = defineEndpoint({
  ...NONE,
  id: 'checks.test',
  action: 'checks.test',
  minRole: 'engineer',
  audited: false,
  idempotent: false,
  method: 'POST',
  path: '/api/v1/checks/test',
  auth: USER,
  body: TestCheckRequestWithService,
  response: TestCheckResponse,
  status: 200,
  summary: 'Run a check once without saving it',
});

/** TODO-contracts: one check (the web form of T-039 cannot edit without it). Same visibility as the list of its service. */
export const checksGet = defineEndpoint({
  ...NONE,
  id: 'checks.get',
  action: 'checks.view',
  method: 'GET',
  path: '/api/v1/checks/{id}',
  auth: userOrToken('checks:write'),
  params: CheckIdParams,
  response: Check,
  summary: 'One check',
});

/** Why a check runs nowhere (Q-62): it is kept and shown, never deleted. */
export const NOT_RUNNING_REASONS = ['no_environments', 'agent_removed', 'agent_offline'] as const;
export const NotRunningReason = z.enum(NOT_RUNNING_REASONS);

/** At most this many rows; `truncated` says there are more (the web reads at most 5000). */
export const MAX_NOT_RUNNING = 1000;

export const NotRunningCheck = z.object({
  id: Uuid,
  kind: z.string().max(20),
  /** A label made from the kind and the config (a check has no name of its own): `GET /health`, `db.example.com:5432`. */
  name: text(200),
  service_id: Uuid,
  service_name: Name,
  reason: NotRunningReason,
});

/** TODO-contracts: `GET /checks/not-running` (Q-62), as the web of T-076 assumed (`{items: [{id, name, service_name, reason}]}`). */
export const checksNotRunning = defineEndpoint({
  ...NONE,
  id: 'checks.notRunning',
  action: 'checks.view',
  method: 'GET',
  path: '/api/v1/checks/not-running',
  auth: USER,
  response: z.object({ items: list(NotRunningCheck, MAX_NOT_RUNNING), truncated: z.boolean() }),
  summary: 'Checks that run nowhere, with the reason',
});

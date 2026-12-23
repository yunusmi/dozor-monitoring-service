import type { useApi } from '../../app/public';
import { parseNoContent } from '../services/source';
import { createHttpLatestResultSource, type LatestResultSource } from './allSource';
import {
  parseAgents,
  parseCreated,
  parseSecrets,
  parseServiceInfo,
  parseStoredCheck,
  parseTestOutcome,
  type AgentInfo,
  type CreateBody,
  type SecretInfo,
  type ServiceInfo,
  type StoredCheck,
  type TestOutcome,
} from './contract';

/**
 * API of S4, G1, K1 = `packages/contracts` (checks, services, agents, secrets); paths are relative to the api base.
 * ASSUMPTIONS, one place to change:
 *  - `GET /services/{id}` gives the service with `envs[{env_id, base_url, enabled}]`: the form offers the environments of the service and
 *    shows `base_url` + path in front of the path of an HTTP check. A service that cannot be read stops the screen (with a retry).
 *  - `GET /agents` is open to an engineer (the contract has no minRole); a failure is not fatal: the form then offers cloud locations only.
 *  - `GET /secrets` is admin-only in the contract (Q-54): an engineer may get 403. The form then lets the person type no secret and says
 *    so (a secret is chosen by NAME from a list, never typed). Only names and types are read; a value is never in the answer.
 *  - `POST /checks/test` runs the check once WITHOUT saving: `env_id` is the environment whose `base_url` an HTTP path is joined to,
 *    `run_from` one location, `service_id` the service of the form (an HTTP test without it is `validation_failed`, T-166). The API
 *    runs a test from the cloud only: an agent location is 409 `invalid_state` (`body.run_from`) until T-410, so the form tests from a
 *    cloud location of the check by default. The test of a heartbeat sends no location and the server only judges the schedule.
 *    Every request and answer here is checked against the contract by wire.test.ts (T-167).
 *  - The test is a read-like POST with a FRESH Idempotency-Key per attempt; the create takes the key of the user ACTION.
 *  - `min_locations` of a new check is the contract default DEFAULT_MIN_LOCATIONS (1, owner answer Q-20, T-423). The screens of the
 *    mockups have no field for it (Q-36 covers the bounds of timeout and expectations, not this). A check whose quorum can never be met
 *    is shown with a warning in K1 and in the list (quorum.ts).
 *  - DEVIATION from the brief ("403 shows the forbidden screen"): a 403 on SAVE or on the test is shown inline and the form stays, because the
 *    screen holds a draft the person would lose. A 403 on the SERVICE read (nothing loaded yet) is the forbidden screen.
 *  - An unknown outcome of save (5xx, 408, `idempotency_in_progress`, `mayHaveBeenApplied`, network, timeout, unreadable 2xx) says "may already
 *    be saved", refreshes the checks and the service and keeps the key; only a definite 4xx answer is a refusal and renews the key.
 *  - Editing reads the check with `GET /checks/{id}` and saves with `PATCH /checks/{id}` (idempotent by nature: no Idempotency-Key). The
 *    contract has no version or ETag of a check, so an edit made elsewhere in between is not detected by the client: the server may
 *    answer 409 `conflict`, which the form shows with a way to reload; otherwise the last save wins.
 *  - K4 on a saved SSL check reads the newest result per environment (`GET /checks/{id}/results?env=&limit=1`, contract), see cert.ts
 *    for what it can and cannot say (issuer and expiry are not served: a GAP).
 */
export interface CheckFormSource extends LatestResultSource {
  service(id: string, signal: AbortSignal): Promise<ServiceInfo>;
  agents(signal: AbortSignal): Promise<readonly AgentInfo[]>;
  secrets(signal: AbortSignal): Promise<readonly SecretInfo[]>;
  /** Runs the check once without saving it. A failed check is an ANSWER with `ok: false`; the promise rejects only on a transport problem. */
  test(body: unknown, signal: AbortSignal): Promise<TestOutcome>;
  /** The Idempotency-Key belongs to the user action (kept across retries of it). */
  create(serviceId: string, body: CreateBody, idempotencyKey: string): Promise<{ readonly id: string }>;
  /** A saved check (K1 in edit mode). */
  check(id: string, signal: AbortSignal): Promise<StoredCheck>;
  /** `PATCH /checks/{id}` with the body of `updateBody`. */
  update(id: string, body: Readonly<Record<string, unknown>>): Promise<StoredCheck>;
  /**
   * `DELETE /checks/{id}` -> 204 (T-389, `checks.manage`): the check in every environment, with its results. No Idempotency-Key (the
   * contract takes one only for POST); a repeat after an unknown outcome answers 204 or 404, and 404 is "gone".
   */
  remove(id: string): Promise<void>;
}

const one = (id: string): string => encodeURIComponent(id);

function parseOneService(raw: unknown): ServiceInfo {
  const info = parseServiceInfo(raw);
  if (info === null) throw new TypeError('checks: unreadable service');
  return info;
}

export function createHttpCheckFormSource(api: ReturnType<typeof useApi>): CheckFormSource {
  return {
    ...createHttpLatestResultSource(api),
    service: (id, signal) => api.request({ path: `/services/${one(id)}`, signal, parse: parseOneService }),
    agents: (signal) => api.request({ path: '/agents', signal, parse: parseAgents }),
    secrets: (signal) => api.request({ path: '/secrets', signal, parse: parseSecrets }),
    test: (body, signal) => api.request({ method: 'POST', path: '/checks/test', body, idempotencyKey: api.newIdempotencyKey(), signal, parse: parseTestOutcome }),
    create: (serviceId, body, idempotencyKey) =>
      api.request({ method: 'POST', path: `/services/${one(serviceId)}/checks`, body, idempotencyKey, parse: parseCreated }),
    check: (id, signal) => api.request({ path: `/checks/${one(id)}`, signal, parse: parseStoredCheck }),
    update: (id, body) => api.request({ method: 'PATCH', path: `/checks/${one(id)}`, body, parse: parseStoredCheck }),
    remove: (id) => api.request({ method: 'DELETE', path: `/checks/${one(id)}`, parse: parseNoContent }),
  };
}

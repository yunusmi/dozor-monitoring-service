import { z } from 'zod';
import { EnvKey, LIMITS, NONE, Name, QueryFlag, Timestamp, USER, Uuid, defineEndpoint, list, text } from '../common/index.ts';

export const Environment = z.object({
  id: Uuid,
  name: Name,
  key: EnvKey,
  oncall_enabled: z.boolean(),
  copied_from: Uuid.nullable(),
  created_at: Timestamp,
});
/**
 * S1 (T-350): what lives in a live environment, counted by the server when the list is read. `services`: services with an entry for
 * the environment (also one switched off there); `checks`: checks of those services that run in it (their own list names it or is
 * null); `open_incidents`: incidents of the environment that are not resolved (grouped ones too).
 */
export const EnvironmentSummary = z.object({
  services: z.int().min(0),
  checks: z.int().min(0),
  open_incidents: z.int().min(0),
});
/** A row of `GET /environments`: the environment and its summary. */
export const EnvironmentListItem = Environment.extend({ summary: EnvironmentSummary });
export const CreateEnvironmentRequest = z.strictObject({ name: Name, key: EnvKey, oncall_enabled: z.boolean().optional() });

/** Host pattern with the `{service}` substitution (BUSINESS_LOGIC 2), e.g. `{service}.padelapp.club`. */
export const HostPattern = text(253, 1).regex(/^[a-z0-9.{}-]+$/);
export const CopyEnvironmentRequest = z.strictObject({
  name: Name,
  key: EnvKey,
  rewrite: z.strictObject({ from: HostPattern, to: HostPattern }),
  // Defaults of BUSINESS_LOGIC 2: checks and rules yes, secrets and on-call no.
  copy: z.strictObject({
    checks: z.boolean().default(true),
    rules: z.boolean().default(true),
    secrets: z.boolean().default(false),
    oncall: z.boolean().default(false),
  }),
});
export const CopyEnvironmentQuery = z.strictObject({ dry_run: QueryFlag.optional() });
export const CopyPreviewItem = z.object({
  service_id: Uuid,
  service_name: Name,
  from_url: text(2048),
  to_url: text(2048),
  /** False: the host did not match `from`, the address is copied as is and needs a manual edit. */
  matched: z.boolean(),
});
export const CopyPreview = z.object({ items: list(CopyPreviewItem, 1000) });

/** Environments */
export const environmentsList = defineEndpoint({ ...NONE, id: 'environments.list', action: 'view', method: 'GET', path: '/api/v1/environments', auth: USER, response: list(EnvironmentListItem, LIMITS.environments), summary: 'Environments' });

/** Create an environment */
export const environmentsCreate = defineEndpoint({ ...NONE, id: 'environments.create', action: 'environments.create', minRole: 'admin', method: 'POST', path: '/api/v1/environments', auth: USER, body: CreateEnvironmentRequest, response: Environment, summary: 'Create an environment' });

/** Copy an environment with host rewriting; dry_run=true returns the preview */
export const environmentsCopy = defineEndpoint({
    ...NONE,
    id: 'environments.copy', action: 'environments.copy', minRole: 'admin',
    method: 'POST',
    path: '/api/v1/environments/{id}/copy',
    auth: USER,
    params: z.strictObject({ id: Uuid }),
    query: CopyEnvironmentQuery,
    body: CopyEnvironmentRequest,
    // dry_run=true answers 200 with the preview and creates nothing; otherwise 201 with the new environment.
    response: Environment,
    alsoResponds: [{ status: 200, contentType: 'application/json', schema: CopyPreview, binary: false }],
    summary: 'Copy an environment with host rewriting; dry_run=true returns the preview',
  });

export const endpoints = [environmentsList, environmentsCreate, environmentsCopy] as const;

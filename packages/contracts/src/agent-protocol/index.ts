// Agent protocol: the agent opens `wss://<region host>/agent` (regionEndpoints(region).agent) itself with `Authorization: Bearer dz_agent_...`
// (no inbound ports). One JSON object per message, discriminated by `type`.
import { z } from 'zod';
import { CHECK_KINDS, HttpsUrl, JsonPayload, LIMITS, agentCheckVariants, SecretName, SecretValue, ServiceType, Uuid, list, text } from '../common/index.ts';

/** Seconds between agent heartbeats; an agent silent for more than AGENT_LOST_AFTER_S is "unavailable". */
export const AGENT_HEARTBEAT_INTERVAL_S = 15;
export const AGENT_LOST_AFTER_S = 60;
export const MAX_AGENT_CHECKS = 5000;

/** A check as the agent runs it: only checks and secrets of this agent are sent. */
export const AgentTarget = z.object({
  env_id: Uuid,
  /** The address of the service in this environment, already resolved (service_envs.base_url). */
  base_url: text(2048).nullable(),
});
const agentShape = {
  id: Uuid,
  /** Environments the check runs in: one `targets` entry for each. */
  env_ids: z.array(Uuid).min(1).max(LIMITS.environments),
  targets: list(AgentTarget, LIMITS.environments),
  interval_s: z.int().min(1),
  timeout_ms: z.int().min(1),
};
export const AgentCheck = agentCheckVariants(agentShape);
/** The name (and environment) of a secret the agent needs; the value never travels in this message. */
export const SecretNeeded = z.object({ name: SecretName, env_id: Uuid.nullable() });

/**
 * What the server emits. An agent in the field must not parse it with this schema: one check of a kind it does
 * not know would drop the whole sync. It uses parseConfigSync, which reads the items one by one.
 */
export const ConfigSync = z.object({
  type: z.literal('config.sync'),
  checks: list(AgentCheck, MAX_AGENT_CHECKS),
  secrets_needed: list(SecretNeeded, 5000),
});
export const ConfigSyncEnvelope = z.object({
  type: z.literal('config.sync'),
  checks: z.array(z.unknown()).max(5000),
  secrets_needed: z.array(z.unknown()).max(5000),
});
export interface SkippedCheck {
  readonly index: number;
  readonly kind: string | null;
  readonly reason: 'unknown_kind' | 'invalid';
}
export type ParsedConfigSync =
  | {
      readonly ok: true;
      readonly checks: z.infer<typeof AgentCheck>[];
      readonly secretsNeeded: z.infer<typeof SecretNeeded>[];
      readonly skipped: SkippedCheck[];
      /** Indexes of secrets_needed items that were not understood (one bad name must not drop the whole sync). */
      readonly skippedSecrets: number[];
    }
  | { readonly ok: false };

const KNOWN_KINDS: ReadonlySet<string> = new Set(CHECK_KINDS);
/** Parses a config.sync item by item: a check of an unknown kind or a broken one is skipped and reported. */
export function parseConfigSync(raw: unknown): ParsedConfigSync {
  const envelope = ConfigSyncEnvelope.safeParse(raw);
  if (!envelope.success) return { ok: false };
  const checks: z.infer<typeof AgentCheck>[] = [];
  const skipped: SkippedCheck[] = [];
  envelope.data.checks.forEach((item, index) => {
    const parsed = AgentCheck.safeParse(item);
    if (parsed.success) {
      checks.push(parsed.data);
      return;
    }
    const kind = typeof item === 'object' && item !== null && 'kind' in item && typeof item.kind === 'string' ? item.kind : null;
    skipped.push({ index, kind, reason: kind !== null && KNOWN_KINDS.has(kind) ? 'invalid' : 'unknown_kind' });
  });
  const secretsNeeded: z.infer<typeof SecretNeeded>[] = [];
  const skippedSecrets: number[] = [];
  envelope.data.secrets_needed.forEach((item, index) => {
    const parsed = SecretNeeded.safeParse(item);
    if (parsed.success) secretsNeeded.push(parsed.data);
    else skippedSecrets.push(index);
  });
  return { ok: true, checks, secretsNeeded, skipped, skippedSecrets };
}

/**
 * PROPOSED, NOT DECIDED (needs the decision of T-070): how secret values reach the agent. Until it is decided
 * this message is not part of ServerToAgent and no server may send it.
 */
export const SECRET_DELIVERY_DECIDED = false;
export const SecretsDeliver = z.object({
  type: z.literal('secrets.deliver'),
  secrets: list(z.object({ name: SecretName, env_id: Uuid.nullable(), value: SecretValue }), 5000),
});

export const CheckRunNow = z.object({ type: z.literal('check.run_now'), check_id: Uuid });
export const UpdateAvailable = z.object({
  type: z.literal('update.available'),
  version: text(64, 1),
  url: HttpsUrl,
  sha256: z.string().regex(/^[0-9a-f]{64}$/),
});
/** The longest test run the server asks of an agent (POST /checks/test, TEST_MAX_TIMEOUT_MS of the API). */
export const MAX_AGENT_TEST_TIMEOUT_MS = 10_000;
/**
 * `check.test` (T-410): run `check` once now, for POST /checks/test, and answer `test.result` with the same `request_id`. The check
 * is a draft, not a check of config.sync: nothing of it is kept, it is never scheduled and it sends no `result`. It has exactly one
 * target and `check.id` equals `request_id`. Secret values never travel in it: the config names secrets as config.sync does, and
 * the agent uses only values it already holds (otherwise its answer is `secret_missing`).
 */
export const CheckTest = z.object({
  type: z.literal('check.test'),
  request_id: Uuid,
  check: AgentCheck,
});
/** What an agent reads first: a check of a kind it does not know is answered (`unsupported`), never dropped silently. */
export const CheckTestEnvelope = z.object({ type: z.literal('check.test'), request_id: Uuid, check: z.unknown() });
export const ServerToAgent = z.discriminatedUnion('type', [ConfigSync, CheckRunNow, CheckTest, UpdateAvailable]);
export type ServerToAgent = z.infer<typeof ServerToAgent>;

export const Hello = z.strictObject({
  type: z.literal('hello'),
  json_bounds: z.boolean().optional(),
  version: text(64, 1),
  hostname: text(253, 1),
  /** Networks the agent sees (CIDR), for discovery and "which agent can reach this host". */
  networks: z.array(text(64, 1)).max(100),
});
export const CheckResult = z.strictObject({
  type: z.literal('result'),
  check_id: Uuid,
  env_id: Uuid,
  ok: z.boolean(),
  latency_ms: z.int().min(0).max(600_000).nullable(),
  error: text(1000).nullable(),
  payload: JsonPayload.nullable(),
});
export const DiscoveredItem = z.strictObject({ kind: ServiceType, host: text(253, 1), port: z.int().min(1).max(65535) });
export const DiscoverResult = z.strictObject({ type: z.literal('discover.result'), items: z.array(DiscoveredItem).max(1000) });
export const AgentHeartbeat = z.strictObject({ type: z.literal('heartbeat') });
const TestMs = z.number().min(0).max(600_000).nullable();
/**
 * The answer of an agent to `check.test` (T-410): the fields of the answer of POST /checks/test (checks TestCheckResponse), bounded
 * the same way. `error` is a code or a short text (`secret_missing`, `busy`, `timeout`, `unsupported`, the checker's error).
 */
export const TestResult = z.strictObject({
  type: z.literal('test.result'),
  request_id: Uuid,
  ok: z.boolean(),
  status: z.int().min(0).max(999).nullable(),
  latency_ms: TestMs,
  phases: z.strictObject({ dns: TestMs, tcp: TestMs, tls: TestMs, ttfb: TestMs }),
  body_preview: text(4096).nullable(),
  assertions: z.array(z.strictObject({ name: text(200), ok: z.boolean() })).max(50),
  error: text(1000).nullable(),
});
export const AgentToServer = z.discriminatedUnion('type', [Hello, CheckResult, DiscoverResult, AgentHeartbeat, TestResult]);
export type AgentToServer = z.infer<typeof AgentToServer>;

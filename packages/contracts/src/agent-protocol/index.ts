// Agent protocol: the agent opens `wss://dozor.dev/agent` itself with `Authorization: Bearer dz_agent_...`
// (no inbound ports). One JSON object per message, discriminated by `type`.
import { z } from 'zod';
import { JsonPayload, ServiceType, Uuid, checkVariants, list, text, SecretName } from '../common/index.ts';

/** Seconds between agent heartbeats; an agent silent for more than AGENT_LOST_AFTER_S is "unavailable". */
export const AGENT_HEARTBEAT_INTERVAL_S = 15;
export const AGENT_LOST_AFTER_S = 60;
export const MAX_AGENT_CHECKS = 5000;

/** A check as the agent runs it: only checks and secrets of this agent are sent. */
export const AgentCheck = checkVariants('res', {
  id: Uuid,
  env_ids: z.array(Uuid).max(100).nullable(),
  interval_s: z.int().min(1),
  timeout_ms: z.int().min(1),
});
/** The name (and environment) of a secret the agent needs; the value never travels in this message. */
export const SecretNeeded = z.object({ name: SecretName, env_id: Uuid.nullable() });

export const ConfigSync = z.object({
  type: z.literal('config.sync'),
  checks: list(AgentCheck, MAX_AGENT_CHECKS),
  secrets_needed: list(SecretNeeded, 5000),
});
export const CheckRunNow = z.object({ type: z.literal('check.run_now'), check_id: Uuid });
export const UpdateAvailable = z.object({
  type: z.literal('update.available'),
  version: text(64, 1),
  url: z.url({ protocol: /^https$/ }).max(2048),
  sha256: z.string().regex(/^[0-9a-f]{64}$/),
});
export const ServerToAgent = z.discriminatedUnion('type', [ConfigSync, CheckRunNow, UpdateAvailable]);
export type ServerToAgent = z.infer<typeof ServerToAgent>;

export const Hello = z.strictObject({
  type: z.literal('hello'),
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
export const AgentToServer = z.discriminatedUnion('type', [Hello, CheckResult, DiscoverResult, AgentHeartbeat]);
export type AgentToServer = z.infer<typeof AgentToServer>;

/** An older agent must ignore a message type it does not know (the server may be newer). */
export function isKnownServerMessageType(type: unknown): boolean {
  return typeof type === 'string' && ['config.sync', 'check.run_now', 'update.available'].includes(type);
}

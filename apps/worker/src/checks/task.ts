// What crosses into the isolated thread for one run, and what comes back. Plain data only (structured clone).
//
// The task carries the minimum: the check's own config (secrets referenced by name), the address of the environment, and the values
// of exactly the secrets the config names for this environment, already decrypted. No key, no database address, nothing of another
// check or company.
import type { RunResult } from '../runner/runner.ts';
import type { NetworkProfile } from './rules.ts';

export const CLOUD_KINDS = ['http', 'ssl', 'dns', 'tcp', 'postgres', 'redis', 'rabbitmq', 'kafka', 'k8s', 'node'] as const;
export type CloudKind = (typeof CLOUD_KINDS)[number];

export interface CheckTask {
  readonly kind: CloudKind;
  /** The config as the contract parsed it (defaults filled in). */
  readonly config: unknown;
  /** service_envs.base_url of the environment; null when it has none. */
  readonly baseUrl: string | null;
  /** Values by secret name, only the names the config references and only those that have a value for this environment. */
  readonly secrets: Readonly<Record<string, string>>;
  readonly timeoutMs: number;
  readonly intervalS: number;
  /** What the previous run of this check, environment and location left (redis, rabbitmq, k8s, node); null for none. */
  readonly previous: unknown;
  readonly nowMs: number;
  readonly network: NetworkProfile;
}

export interface TaskOutput {
  readonly result: RunResult;
  /** State for the next run; null: keep the one there is. */
  readonly state: unknown;
}

/** Names of every `{secret: name}` reference in a config (headers, password, ca, auth, token), in the order found, once each. */
export function secretNames(config: unknown): string[] {
  const names = new Set<string>();
  const visit = (value: unknown, depth: number): void => {
    if (depth > 8 || typeof value !== 'object' || value === null) return;
    if (Array.isArray(value)) {
      for (const item of value) visit(item, depth + 1);
      return;
    }
    for (const [key, item] of Object.entries(value)) {
      if (key === 'secret' && typeof item === 'string') names.add(item);
      else visit(item, depth + 1);
    }
  };
  visit(config, 0);
  return [...names];
}

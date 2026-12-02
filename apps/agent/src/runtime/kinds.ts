import type { AgentCheck as AgentCheckSchema } from '@dozor/contracts/agent-protocol';
import type { z } from 'zod';

/** A check as config.sync delivers it (parsed by parseConfigSync). */
export type AgentCheck = z.infer<typeof AgentCheckSchema>;
/** Kinds an agent runs: every kind of the contract except heartbeat. */
export type CheckKind = AgentCheck['kind'];
export type CheckOf<K extends CheckKind> = Extract<AgentCheck, { kind: K }>;

export const AGENT_KINDS: readonly CheckKind[] = ['http', 'ssl', 'dns', 'tcp', 'postgres', 'redis', 'rabbitmq', 'kafka', 'k8s', 'node'];

// The only file of this feature that imports @dozor/contracts (checks, services, agents, secrets, common). Everything else imports from here.
import { toClient, list, CLOUD_REGIONS, CHECK_KINDS } from '@dozor/contracts/common';
import { Check, CreateCheckRequest, TestCheckRequest, TestCheckResponse, SENSITIVE_HEADERS, DNS_TYPES, KAFKA_SASL, HTTP_CHECK_METHODS, MIN_INTERVAL_S, MAX_INTERVAL_S } from '@dozor/contracts/checks';
import { Agent } from '@dozor/contracts/agents';
import { Secret, SECRET_TYPES } from '@dozor/contracts/secrets';
import { Service } from '@dozor/contracts/services';

export { CLOUD_REGIONS, CHECK_KINDS, SECRET_TYPES, DNS_TYPES, KAFKA_SASL, HTTP_CHECK_METHODS, SENSITIVE_HEADERS, MIN_INTERVAL_S, MAX_INTERVAL_S };

const CLIENT_SERVICE = toClient(Service);
const CLIENT_AGENTS = toClient(list(Agent, 1000));
const CLIENT_SECRETS = toClient(list(Secret, 1000));
const CLIENT_CHECK = toClient(Check);
const CLIENT_TEST = toClient(TestCheckResponse);

export type CheckKind = (typeof CHECK_KINDS)[number];
export type SecretType = (typeof SECRET_TYPES)[number];

/** Body of `POST /services/{id}/checks` and of `POST /checks/test`: what the contract schema accepts. */
export interface CreateBody {
  readonly kind: CheckKind;
  readonly config: Readonly<Record<string, unknown>>;
  readonly severity: string;
  readonly [field: string]: unknown;
}

export const isKnownKind = (k: string): k is CheckKind => (CHECK_KINDS as readonly string[]).includes(k);

/** The last word on a request: a body the contract would refuse is a client error and nothing is sent. */
export function createBodyIsValid(body: unknown): boolean {
  return CreateCheckRequest.safeParse(body).success;
}

export function testBodyIsValid(body: unknown): boolean {
  return TestCheckRequest.safeParse(body).success;
}

/** The first problem of a body: the path of the field (`config.port`) or null when it is fine. */
export function firstIssuePath(body: unknown): readonly (string | number)[] | null {
  const parsed = CreateCheckRequest.safeParse(body);
  if (parsed.success) return null;
  const issue = parsed.error.issues[0];
  return issue === undefined ? [] : (issue.path as readonly (string | number)[]);
}

export interface ServiceEnvEntry {
  readonly envId: string;
  readonly baseUrl: string | null;
  readonly enabled: boolean;
  /** A name for the environment when the session does not know the id (the contract has none: only the fake brings it). */
  readonly label?: string;
}

export interface ServiceInfo {
  readonly id: string;
  readonly name: string;
  readonly envs: readonly ServiceEnvEntry[];
}

export function parseServiceInfo(raw: unknown): ServiceInfo | null {
  const parsed = CLIENT_SERVICE.safeParse(raw);
  if (!parsed.success) return null;
  const s = parsed.data;
  return { id: s.id, name: s.name, envs: s.envs.map((e) => ({ envId: e.env_id, baseUrl: e.base_url, enabled: e.enabled })) };
}

export interface AgentInfo {
  readonly id: string;
  readonly name: string;
  readonly envIds: readonly string[];
  readonly online: boolean;
}

/** A list the contract cannot read is an error (a half list would hide an agent): the form then offers the cloud locations only. */
export function parseAgents(raw: unknown): AgentInfo[] {
  const parsed = CLIENT_AGENTS.safeParse(raw);
  if (!parsed.success) throw new TypeError('checks: the list of agents does not match the contract');
  return parsed.data.map((a) => ({ id: a.id, name: a.name, envIds: [...a.env_ids], online: a.status === 'online' }));
}

export interface SecretInfo {
  readonly name: string;
  /** One of SECRET_TYPES, or a string of a newer server. */
  readonly type: string;
}

/** Only names and types: the form never sees a value (the server never sends one). */
export function parseSecrets(raw: unknown): SecretInfo[] {
  const parsed = CLIENT_SECRETS.safeParse(raw);
  if (!parsed.success) throw new TypeError('checks: the list of secrets does not match the contract');
  return parsed.data.map((s) => ({ name: s.name, type: s.type }));
}

export function parseCreated(raw: unknown): { readonly id: string } {
  const parsed = CLIENT_CHECK.safeParse(raw);
  const id: unknown = parsed.success ? parsed.data.id : null;
  if (typeof id !== 'string') throw new TypeError('checks: the saved check does not match the contract');
  return { id };
}

export interface TestOutcome {
  readonly ok: boolean;
  readonly status: number | null;
  readonly latencyMs: number | null;
  readonly phases: { readonly dns: number | null; readonly tcp: number | null; readonly tls: number | null; readonly ttfb: number | null };
  /** Customer data (a response body): shown as text only. */
  readonly bodyPreview: string | null;
  readonly assertions: readonly { readonly name: string; readonly ok: boolean }[];
  readonly error: string | null;
}

export function parseTestOutcome(raw: unknown): TestOutcome {
  const parsed = CLIENT_TEST.safeParse(raw);
  if (!parsed.success) throw new TypeError('checks: the test answer does not match the contract');
  const r = parsed.data;
  return {
    ok: r.ok,
    status: r.status,
    latencyMs: r.latency_ms,
    phases: { dns: r.phases.dns, tcp: r.phases.tcp, tls: r.phases.tls, ttfb: r.phases.ttfb },
    bodyPreview: r.body_preview,
    assertions: r.assertions.map((a) => ({ name: a.name, ok: a.ok })),
    error: r.error ?? null,
  };
}

// Answers and audit snapshots of checks. A limited reader sees only the environments in view of an own list (Q-51); a list that is
// null (all of the service) stays null. The heartbeat token is never in an answer of a check (T-209): the row keeps it as a hash and an
// envelope (the database refuses it in `config`), and only GET /checks/{id}/heartbeat-url shows it, audited (checks.controller.ts `heartbeatUrl`).
import type { StoredCheck } from './store.ts';

/** A heartbeat config without a `token` key, whatever the row holds: a read never carries the ping token. */
function withoutToken(config: StoredCheck['config']): StoredCheck['config'] {
  return Object.fromEntries(Object.entries(config).filter(([key]) => key !== 'token'));
}

/** `shownEnvIds`: the environments in view (objectView); null for a caller of every environment. */
export function checkView(check: StoredCheck, shownEnvIds: readonly string[] | null): Record<string, unknown> {
  const envIds = check.envIds === null || shownEnvIds === null ? check.envIds : check.envIds.filter((id) => shownEnvIds.includes(id));
  const common = {
    id: check.id,
    service_id: check.serviceId,
    kind: check.kind,
    severity: check.severity,
    // An own list never shows as empty (the contract: null or at least one); a reader that sees none of it never sees the check.
    env_ids: envIds !== null && envIds.length === 0 ? check.envIds : envIds,
    created_at: check.createdAt.toISOString(),
    updated_at: check.updatedAt.toISOString(),
  };
  if (check.kind === 'heartbeat') return { ...common, config: withoutToken(check.config) };
  return {
    ...common,
    config: check.config,
    interval_s: check.intervalS,
    timeout_ms: check.timeoutMs,
    run_from: [...check.runFrom],
    flap_n: check.flapN,
    flap_m: check.flapM,
    min_locations: check.minLocations,
  };
}

/** Plain snapshot for the audit log: no token, no envelope (secrets are referenced by name only). */
export function checkAudit(check: StoredCheck): Record<string, unknown> {
  return {
    id: check.id,
    service_id: check.serviceId,
    kind: check.kind,
    config: check.config,
    interval_s: check.intervalS,
    timeout_ms: check.timeoutMs,
    severity: check.severity,
    run_from: [...check.runFrom],
    env_ids: check.envIds,
    flap_n: check.flapN,
    flap_m: check.flapM,
    min_locations: check.minLocations,
  };
}

const short = (text: string, max = 200): string => (text.length <= max ? text : `${text.slice(0, max - 1)}…`);
const str = (value: unknown): string => (typeof value === 'string' ? value : typeof value === 'number' ? String(value) : '');

/** A label of a check for lists (a check has no name): `GET /health`, `db.example.com:5432`. Never a secret: references are names. */
export function checkLabel(check: Pick<StoredCheck, 'kind' | 'config'>): string {
  const c = check.config;
  switch (check.kind) {
    case 'http':
      return short(`${str(c['method'])} ${str(c['path'])}`);
    case 'ssl':
    case 'tcp':
    case 'redis':
      return short(`${check.kind} ${str(c['host'])}:${str(c['port'])}`);
    case 'postgres':
      return short(`postgres ${str(c['host'])}:${str(c['port'])}/${str(c['db'])}`);
    case 'dns':
      return short(`dns ${str(c['type'])} ${str(c['name'])}`);
    case 'kafka':
      return short(`kafka ${str(c['groups'])}`);
    case 'rabbitmq':
      return short(`rabbitmq ${str(c['vhost'])} ${str(c['queues'])}`);
    case 'k8s':
      return short(`k8s ${str(c['namespace'])} ${str(c['selector'])}`);
    case 'node':
      return short(`node ${str(c['url'])}`);
    case 'heartbeat':
      return short(`heartbeat ${str(c['cron'])}`);
  }
}

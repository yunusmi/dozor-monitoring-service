// GET /orgs/{org}/export (owner, Q-34 6): every table of the company as JSON files in a zip. Each file names its columns explicitly
// (an allow list): hashes of tokens, encrypted secret values and heartbeat tokens are never read, and a column added later is not
// exported until somebody adds it here. Everything is read in the tenant scope of the request, so only this company is seen.
import type { TenantScope } from '@dozor/database/client';
import { toEnvScope } from '@dozor/database/models/core';
import { ApiError, type ApiModels, type WherePart } from '../../app/index.ts';
import { type ZipEntry, zip } from './zip.ts';

/** Uncompressed JSON of one export at most; the API answers with one buffer, so this also bounds its memory. */
export const MAX_EXPORT_BYTES = 64 * 1024 * 1024;
/** Rows of one table except the audit log (the product limits are far below). */
export const MAX_TABLE_ROWS = 100_000;
const AUDIT_BATCH = 2_000;
export const EXPORT_FORMAT = 'dozor-export/1';

const OR = Symbol.for('or');
const GT = Symbol.for('gt');

const tooLarge = (): ApiError => new ApiError('limit_reached', 'the company has more data than one export can hold');

class Budget {
  #used = 0;
  take(bytes: number): void {
    this.#used += bytes;
    if (this.#used > MAX_EXPORT_BYTES) throw tooLarge();
  }
}

/** A JSON array with one row per line: readable, and diffs of two exports stay small. */
function jsonLines(rows: readonly unknown[]): string {
  return rows.length === 0 ? '[]\n' : `[\n${rows.map((row) => JSON.stringify(row)).join(',\n')}\n]\n`;
}

function bounded<T>(rows: readonly T[]): readonly T[] {
  if (rows.length > MAX_TABLE_ROWS) throw tooLarge();
  return rows;
}

type Scope = Pick<TenantScope<ApiModels>, 'models' | 'transaction' | 'orgId'>;
type AuditRow = InstanceType<ApiModels['AuditLog']>;

export interface CompanyExport {
  readonly archive: Buffer;
  readonly files: readonly string[];
}

export async function exportCompany(scope: Scope, now: Date): Promise<CompanyExport> {
  const { models, transaction, orgId } = scope;
  const limit = MAX_TABLE_ROWS + 1;
  const budget = new Budget();
  const entries: ZipEntry[] = [];
  const add = (name: string, value: unknown): void => {
    const text = Array.isArray(value) ? jsonLines(value) : `${JSON.stringify(value, null, 2)}\n`;
    const data = Buffer.from(text, 'utf8');
    budget.take(data.length);
    entries.push({ name, data });
  };

  const org = await models.Org.findOne({
    where: { id: orgId },
    attributes: ['id', 'name', 'slug', 'region', 'timezone', 'aiEnabled', 'deletionRequestedAt', 'createdAt', 'updatedAt'],
    transaction,
  });
  if (org === null) throw new ApiError('not_found', 'no such company');
  add('org.json', {
    id: org.id,
    name: org.name,
    slug: org.slug,
    region: org.region,
    timezone: org.timezone,
    ai_enabled: org.aiEnabled,
    deletion_requested_at: org.deletionRequestedAt,
    created_at: org.createdAt,
    updated_at: org.updatedAt,
  });

  const settings = await models.OrgSettings.findOne({
    attributes: ['mfaRequired', 'signInOnly', 'rawRetentionDays', 'aggregateRetentionDays', 'updatedAt'],
    transaction,
  });
  add(
    'settings.json',
    settings === null
      ? null
      : {
          mfa_required: settings.mfaRequired,
          sign_in_only: settings.signInOnly,
          raw_retention_days: settings.rawRetentionDays,
          aggregate_retention_days: settings.aggregateRetentionDays,
          updated_at: settings.updatedAt,
        },
  );

  const environments = bounded(
    await models.Environment.findAll({ attributes: ['id', 'name', 'key', 'oncallEnabled', 'copiedFrom', 'createdAt'], order: [['createdAt', 'ASC'], ['id', 'ASC']], limit, transaction }),
  );
  add(
    'environments.json',
    environments.map((e) => ({ id: e.id, name: e.name, key: e.key, oncall_enabled: e.oncallEnabled, copied_from: e.copiedFrom, created_at: e.createdAt })),
  );

  const memberships = bounded(
    await models.Membership.findAll({ attributes: ['userId', 'role', 'scopeKind', 'envScope', 'teams', 'createdAt'], order: [['createdAt', 'ASC'], ['userId', 'ASC']], limit, transaction }),
  );
  // The policy of users shows the members of the current company only.
  const users = await models.User.findAll({ where: { id: memberships.map((m) => m.userId) }, attributes: ['id', 'name', 'email'], transaction });
  const person = new Map(users.map((u) => [u.id, u]));
  add(
    'members.json',
    memberships.map((m) => ({
      user_id: m.userId,
      name: person.get(m.userId)?.name ?? null,
      email: person.get(m.userId)?.email ?? null,
      role: m.role,
      env_scope: toEnvScope(m),
      teams: m.teams,
      joined_at: m.createdAt,
    })),
  );

  const invites = bounded(
    await models.Invite.findAll({
      attributes: ['id', 'email', 'role', 'scopeKind', 'envScope', 'invitedBy', 'createdAt', 'expiresAt', 'acceptedAt'],
      order: [['createdAt', 'ASC'], ['id', 'ASC']],
      limit,
      transaction,
    }),
  );
  add(
    'invites.json',
    invites.map((i) => ({
      id: i.id,
      email: i.email,
      role: i.role,
      env_scope: toEnvScope(i),
      invited_by: i.invitedBy,
      created_at: i.createdAt,
      expires_at: i.expiresAt,
      accepted_at: i.acceptedAt,
    })),
  );

  const tokens = bounded(
    await models.ApiToken.findAll({
      attributes: ['id', 'name', 'mask', 'scopes', 'scopeKind', 'envScope', 'createdBy', 'createdAt', 'expiresAt', 'lastUsedAt'],
      order: [['createdAt', 'ASC'], ['id', 'ASC']],
      limit,
      transaction,
    }),
  );
  add(
    'api_tokens.json',
    tokens.map((t) => ({
      id: t.id,
      name: t.name,
      prefix: t.mask,
      scopes: t.scopes,
      env_scope: toEnvScope(t),
      created_by: t.createdBy,
      created_at: t.createdAt,
      expires_at: t.expiresAt,
      last_used_at: t.lastUsedAt,
    })),
  );

  const agents = bounded(
    await models.Agent.findAll({ attributes: ['id', 'name', 'version', 'envIds', 'status', 'lastSeenAt', 'createdAt'], order: [['createdAt', 'ASC'], ['id', 'ASC']], limit, transaction }),
  );
  add(
    'agents.json',
    agents.map((a) => ({ id: a.id, name: a.name, version: a.version, env_ids: a.envIds, status: a.status, last_seen_at: a.lastSeenAt, created_at: a.createdAt })),
  );

  const domains = bounded(
    await models.DomainVerification.findAll({ attributes: ['id', 'domain', 'method', 'verifiedAt', 'lastCheckedAt', 'createdAt'], order: [['createdAt', 'ASC'], ['id', 'ASC']], limit, transaction }),
  );
  add(
    'domain_verifications.json',
    domains.map((d) => ({ id: d.id, domain: d.domain, method: d.method, verified_at: d.verifiedAt, last_checked_at: d.lastCheckedAt, created_at: d.createdAt })),
  );

  const services = bounded(
    await models.Service.findAll({ attributes: ['id', 'name', 'type', 'ownerTeam', 'managedBy', 'createdAt'], order: [['createdAt', 'ASC'], ['id', 'ASC']], limit, transaction }),
  );
  add(
    'services.json',
    services.map((s) => ({ id: s.id, name: s.name, type: s.type, owner_team: s.ownerTeam, managed_by: s.managedBy, created_at: s.createdAt })),
  );

  const serviceEnvs = bounded(
    await models.ServiceEnv.findAll({ attributes: ['serviceId', 'envId', 'baseUrl', 'addressVia', 'enabled'], order: [['serviceId', 'ASC'], ['envId', 'ASC']], limit, transaction }),
  );
  add(
    'service_envs.json',
    serviceEnvs.map((s) => ({ service_id: s.serviceId, env_id: s.envId, base_url: s.baseUrl, address_via: s.addressVia, enabled: s.enabled })),
  );

  const deps = bounded(
    await models.ServiceDep.findAll({ attributes: ['serviceId', 'dependsOnId', 'source', 'confirmedAt', 'createdAt'], order: [['serviceId', 'ASC'], ['dependsOnId', 'ASC']], limit, transaction }),
  );
  add(
    'service_deps.json',
    deps.map((d) => ({ service_id: d.serviceId, depends_on_id: d.dependsOnId, source: d.source, confirmed_at: d.confirmedAt, created_at: d.createdAt })),
  );

  const checks = bounded(
    await models.Check.findAll({
      attributes: ['id', 'serviceId', 'kind', 'config', 'intervalS', 'timeoutMs', 'severity', 'runFrom', 'envIds', 'flapN', 'flapM', 'minLocations', 'createdAt', 'updatedAt'],
      order: [['createdAt', 'ASC'], ['id', 'ASC']],
      limit,
      transaction,
    }),
  );
  add(
    'checks.json',
    checks.map((c) => ({
      id: c.id,
      service_id: c.serviceId,
      kind: c.kind,
      // Secrets are only referenced by name in a config (`{secret: name}`), never by value.
      config: c.config,
      interval_s: c.intervalS,
      timeout_ms: c.timeoutMs,
      severity: c.severity,
      run_from: c.runFrom,
      env_ids: c.envIds,
      flap_n: c.flapN,
      flap_m: c.flapM,
      min_locations: c.minLocations,
      created_at: c.createdAt,
      updated_at: c.updatedAt,
    })),
  );

  const secrets = bounded(
    await models.Secret.findAll({ attributes: ['id', 'name', 'type', 'usedBy', 'createdAt', 'updatedAt'], order: [['createdAt', 'ASC'], ['id', 'ASC']], limit, transaction }),
  );
  // Names and types only: the values stay encrypted in the database and are never exported.
  add(
    'secrets.json',
    secrets.map((s) => ({ id: s.id, name: s.name, type: s.type, used_by: s.usedBy, created_at: s.createdAt, updated_at: s.updatedAt })),
  );

  const audit: unknown[] = [];
  let auditBytes = 0;
  let after: { at: Date; id: string } | null = null;
  for (;;) {
    const page: { at: Date; id: string } | null = after;
    const where: WherePart = page === null ? {} : { [OR]: [{ at: { [GT]: page.at } }, { at: page.at, id: { [GT]: page.id } }] };
    const rows: AuditRow[] = await models.AuditLog.findAll({
      where,
      attributes: ['id', 'actorType', 'actorId', 'action', 'objectType', 'objectId', 'envId', 'diff', 'source', 'at'],
      order: [['at', 'ASC'], ['id', 'ASC']],
      limit: AUDIT_BATCH,
      transaction,
    });
    for (const r of rows) {
      const row = { id: r.id, at: r.at, actor_type: r.actorType, actor_id: r.actorId, source: r.source, action: r.action, object_type: r.objectType, object_id: r.objectId, env_id: r.envId, diff: r.diff };
      auditBytes += Buffer.byteLength(JSON.stringify(row)) + 2;
      // Checked as it grows: the log is the only table that may be large.
      if (auditBytes > MAX_EXPORT_BYTES) throw tooLarge();
      audit.push(row);
    }
    const last: AuditRow | undefined = rows.at(-1);
    if (rows.length < AUDIT_BATCH || last === undefined) break;
    after = { at: last.at, id: last.id };
  }
  add('audit_log.json', audit);

  const files = entries.map((entry) => entry.name);
  add('manifest.json', { format: EXPORT_FORMAT, org_id: orgId, exported_at: now, files: [...files, 'manifest.json'] });
  return { archive: zip(entries, now), files: [...files, 'manifest.json'] };
}

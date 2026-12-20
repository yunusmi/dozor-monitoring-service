// GET /orgs/{org}/export (owner, Q-34 6): every table of the company as JSON files in a zip. Each file names its columns explicitly
// (an allow list): hashes and masks of tokens, encrypted secret values and heartbeat tokens are never read, and a column added later is
// not exported until somebody adds it here. Everything is read in the tenant scope of the request, so only this company is seen.
// Memory: every table is read in keyset batches; a batch becomes one Buffer chunk (each row serialised once) that goes straight into
// the asynchronous deflate of the zip writer. One budget counts the uncompressed bytes of all files together.
import type { TenantScope } from '@dozor/database/client';
import { toEnvScope } from '@dozor/database/models/core';
import { ApiError, type ApiModels, type WherePart } from '../../app/index.ts';
import { ZipWriter } from './zip.ts';

/** Uncompressed JSON of one export at most, all files together. */
export const MAX_EXPORT_BYTES = 64 * 1024 * 1024;
export const EXPORT_BATCH = 1_000;
/** Rows of the audit log per batch: a diff may be 64 KiB, so a batch stays below about 13 MiB. */
export const AUDIT_EXPORT_BATCH = 200;
export const EXPORT_FORMAT = 'dozor-export/1';

const OR = Symbol.for('or');
const GT = Symbol.for('gt');

const tooLarge = (): ApiError => new ApiError('limit_reached', 'the company has more data than one export can hold');

export class Budget {
  #used = 0;
  constructor(private readonly max: number = MAX_EXPORT_BYTES) {}
  take(bytes: number): void {
    this.#used += bytes;
    if (this.#used > this.max) throw tooLarge();
  }
  get used(): number {
    return this.#used;
  }
}

type Scope = Pick<TenantScope<ApiModels>, 'models' | 'transaction' | 'orgId'>;
type Order = [string, 'ASC'][];
interface Query {
  readonly where: WherePart;
  readonly order: Order;
  readonly limit: number;
}

/** `(k1, k2, ...) > (v1, v2, ...)` of the last row, as Sequelize conditions (the keys are attribute names). */
export function after(keys: readonly string[], last: Readonly<Record<string, unknown>> | null): WherePart {
  if (last === null) return {};
  const options = keys.map((key, i) => {
    const condition: Record<string | symbol, unknown> = {};
    for (const earlier of keys.slice(0, i)) condition[earlier] = last[earlier];
    condition[key] = { [GT]: last[key] };
    return condition;
  });
  return { [OR]: options };
}

/** One JSON array, one row per line: `[`, the batches, `]`. Every row is serialised once, a batch is one chunk. */
async function* table<R extends object>(
  budget: Budget,
  keys: readonly (keyof R & string)[],
  fetch: (query: Query) => Promise<R[]>,
  map: (rows: R[]) => Promise<readonly unknown[]> | readonly unknown[],
  batch: number = EXPORT_BATCH,
): AsyncGenerator<Buffer> {
  let last: R | null = null;
  let first = true;
  const open = Buffer.from('[');
  budget.take(open.length);
  yield open;
  for (;;) {
    const rows: R[] = await fetch({ where: after(keys, last as Record<string, unknown> | null), order: keys.map((k) => [k, 'ASC']), limit: batch });
    if (rows.length > 0) {
      const lines = (await map(rows)).map((row) => JSON.stringify(row));
      const chunk = Buffer.from(`${first ? '\n' : ',\n'}${lines.join(',\n')}`, 'utf8');
      budget.take(chunk.length);
      first = false;
      yield chunk;
    }
    if (rows.length < batch) break;
    last = rows[rows.length - 1] ?? null;
  }
  const close = Buffer.from(first ? ']\n' : '\n]\n');
  budget.take(close.length);
  yield close;
}

function single(budget: Budget, value: unknown): Buffer[] {
  const data = Buffer.from(`${JSON.stringify(value, null, 2)}\n`, 'utf8');
  budget.take(data.length);
  return [data];
}

export interface CompanyExport {
  readonly archive: Buffer;
  readonly files: readonly string[];
}

export async function exportCompany(scope: Scope, now: Date, budget: Budget = new Budget()): Promise<CompanyExport> {
  const { models, transaction, orgId } = scope;
  const writer = new ZipWriter(now);
  const files: string[] = [];
  const add = async (name: string, chunks: Iterable<Buffer> | AsyncIterable<Buffer>): Promise<void> => {
    await writer.add(name, chunks);
    files.push(name);
  };

  const org = await models.Org.findOne({
    where: { id: orgId },
    attributes: ['id', 'name', 'slug', 'region', 'timezone', 'aiEnabled', 'deletionRequestedAt', 'createdAt', 'updatedAt'],
    transaction,
  });
  if (org === null) throw new ApiError('not_found', 'no such company');
  await add(
    'org.json',
    single(budget, {
      id: org.id,
      name: org.name,
      slug: org.slug,
      region: org.region,
      timezone: org.timezone,
      ai_enabled: org.aiEnabled,
      deletion_requested_at: org.deletionRequestedAt,
      created_at: org.createdAt,
      updated_at: org.updatedAt,
    }),
  );

  const settings = await models.OrgSettings.findOne({ attributes: ['mfaRequired', 'signInOnly', 'rawRetentionDays', 'aggregateRetentionDays', 'updatedAt'], transaction });
  await add(
    'settings.json',
    single(
      budget,
      settings === null
        ? null
        : {
            mfa_required: settings.mfaRequired,
            sign_in_only: settings.signInOnly,
            raw_retention_days: settings.rawRetentionDays,
            aggregate_retention_days: settings.aggregateRetentionDays,
            updated_at: settings.updatedAt,
          },
    ),
  );

  await add(
    'environments.json',
    table(
      budget,
      ['id'],
      (q) => models.Environment.findAll({ ...q, attributes: ['id', 'name', 'key', 'oncallEnabled', 'copiedFrom', 'createdAt'], transaction }),
      (rows) => rows.map((e) => ({ id: e.id, name: e.name, key: e.key, oncall_enabled: e.oncallEnabled, copied_from: e.copiedFrom, created_at: e.createdAt })),
    ),
  );

  await add(
    'members.json',
    table(
      budget,
      ['userId'],
      (q) => models.Membership.findAll({ ...q, attributes: ['userId', 'role', 'scopeKind', 'envScope', 'teams', 'createdAt'], transaction }),
      async (rows) => {
        // The policy of users shows the members of the current company only.
        const users = await models.User.findAll({ where: { id: rows.map((m) => m.userId) }, attributes: ['id', 'name', 'email'], transaction });
        const person = new Map(users.map((u) => [u.id, u]));
        return rows.map((m) => ({
          user_id: m.userId,
          name: person.get(m.userId)?.name ?? null,
          email: person.get(m.userId)?.email ?? null,
          role: m.role,
          env_scope: toEnvScope(m),
          teams: m.teams,
          joined_at: m.createdAt,
        }));
      },
    ),
  );

  await add(
    'invites.json',
    table(
      budget,
      ['id'],
      (q) => models.Invite.findAll({ ...q, attributes: ['id', 'email', 'role', 'scopeKind', 'envScope', 'teams', 'invitedBy', 'createdAt', 'expiresAt', 'acceptedAt'], transaction }),
      (rows) =>
        rows.map((i) => ({
          id: i.id,
          email: i.email,
          role: i.role,
          env_scope: toEnvScope(i),
          teams: [...i.teams],
          invited_by: i.invitedBy,
          created_at: i.createdAt,
          expires_at: i.expiresAt,
          accepted_at: i.acceptedAt,
        })),
    ),
  );

  // Not the mask: it carries the last characters of the value.
  await add(
    'api_tokens.json',
    table(
      budget,
      ['id'],
      (q) => models.ApiToken.findAll({ ...q, attributes: ['id', 'name', 'scopes', 'scopeKind', 'envScope', 'createdBy', 'createdAt', 'expiresAt', 'lastUsedAt'], transaction }),
      (rows) =>
        rows.map((t) => ({
          id: t.id,
          name: t.name,
          scopes: t.scopes,
          env_scope: toEnvScope(t),
          created_by: t.createdBy,
          created_at: t.createdAt,
          expires_at: t.expiresAt,
          last_used_at: t.lastUsedAt,
        })),
    ),
  );

  await add(
    'agents.json',
    table(
      budget,
      ['id'],
      (q) => models.Agent.findAll({ ...q, attributes: ['id', 'name', 'version', 'envIds', 'status', 'lastSeenAt', 'createdAt'], transaction }),
      (rows) => rows.map((a) => ({ id: a.id, name: a.name, version: a.version, env_ids: a.envIds, status: a.status, last_seen_at: a.lastSeenAt, created_at: a.createdAt })),
    ),
  );

  await add(
    'domain_verifications.json',
    table(
      budget,
      ['id'],
      (q) => models.DomainVerification.findAll({ ...q, attributes: ['id', 'domain', 'method', 'verifiedAt', 'lastCheckedAt', 'createdAt'], transaction }),
      (rows) => rows.map((d) => ({ id: d.id, domain: d.domain, method: d.method, verified_at: d.verifiedAt, last_checked_at: d.lastCheckedAt, created_at: d.createdAt })),
    ),
  );

  await add(
    'services.json',
    table(
      budget,
      ['id'],
      (q) => models.Service.findAll({ ...q, attributes: ['id', 'name', 'type', 'ownerTeam', 'managedBy', 'createdAt'], transaction }),
      (rows) => rows.map((s) => ({ id: s.id, name: s.name, type: s.type, owner_team: s.ownerTeam, managed_by: s.managedBy, created_at: s.createdAt })),
    ),
  );

  await add(
    'service_envs.json',
    table(
      budget,
      ['serviceId', 'envId'],
      (q) => models.ServiceEnv.findAll({ ...q, attributes: ['serviceId', 'envId', 'baseUrl', 'addressVia', 'enabled'], transaction }),
      (rows) => rows.map((s) => ({ service_id: s.serviceId, env_id: s.envId, base_url: s.baseUrl, address_via: s.addressVia, enabled: s.enabled })),
    ),
  );

  await add(
    'service_deps.json',
    table(
      budget,
      ['serviceId', 'dependsOnId'],
      (q) => models.ServiceDep.findAll({ ...q, attributes: ['serviceId', 'dependsOnId', 'source', 'confirmedAt', 'createdAt'], transaction }),
      (rows) => rows.map((d) => ({ service_id: d.serviceId, depends_on_id: d.dependsOnId, source: d.source, confirmed_at: d.confirmedAt, created_at: d.createdAt })),
    ),
  );

  await add(
    'checks.json',
    table(
      budget,
      ['id'],
      (q) =>
        models.Check.findAll({
          ...q,
          attributes: ['id', 'serviceId', 'kind', 'config', 'intervalS', 'timeoutMs', 'severity', 'runFrom', 'envIds', 'flapN', 'flapM', 'minLocations', 'createdAt', 'updatedAt'],
          transaction,
        }),
      (rows) =>
        rows.map((c) => ({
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
    ),
  );

  // Names and types only: the values stay encrypted in the database and are never exported.
  await add(
    'secrets.json',
    table(
      budget,
      ['id'],
      (q) => models.Secret.findAll({ ...q, attributes: ['id', 'name', 'type', 'usedBy', 'createdAt', 'updatedAt'], transaction }),
      (rows) => rows.map((s) => ({ id: s.id, name: s.name, type: s.type, used_by: s.usedBy, created_at: s.createdAt, updated_at: s.updatedAt })),
    ),
  );

  // In the order of time: (at, id).
  await add(
    'audit_log.json',
    table(
      budget,
      ['at', 'id'],
      (q) => models.AuditLog.findAll({ ...q, attributes: ['id', 'actorType', 'actorId', 'action', 'objectType', 'objectId', 'envId', 'diff', 'source', 'at'], transaction }),
      (rows) =>
        rows.map((r) => ({
          id: r.id,
          at: r.at,
          actor_type: r.actorType,
          actor_id: r.actorId,
          source: r.source,
          action: r.action,
          object_type: r.objectType,
          object_id: r.objectId,
          env_id: r.envId,
          diff: r.diff,
        })),
      AUDIT_EXPORT_BATCH,
    ),
  );

  const all = [...files, 'manifest.json'];
  await add('manifest.json', single(budget, { format: EXPORT_FORMAT, org_id: orgId, exported_at: now, files: all }));
  return { archive: writer.finish(), files: all };
}

// X3 audit log (list with filters, CSV), X2 usage cards and the data export of the company. Everything runs in the tenant scope of
// the request (RLS: this company only). Who: the audit log owner and admin (Q-34 8, `audit.view`), the export the owner (Q-34 6,
// `org.export`), the usage any member without a limited scope (`view`). All of them are company-wide: a limited member is refused
// by the pipeline before a handler runs.
import { Controller, Inject } from '@nestjs/common';
import { orgsAudit, orgsExport } from '@dozor/contracts/orgs';
import { MAX_PAGE_LIMIT } from '@dozor/contracts/common';
import {
  ApiError,
  Ctx,
  type Cursor,
  decodeCursor,
  FoundationError,
  keysetQuery,
  Reply,
  type RequestContext,
  Route,
  toPage,
  type WherePart,
} from '../../app/index.ts';
import { AUDIT_CSV_COLUMNS, auditCsvLine, BOM, csvLine } from './csv.ts';
import { exportCompany } from './export.ts';
import { HEAVY_READS, type HeavyReads } from './gate.ts';
import { auditWhere } from './filters.ts';
import { orgsUsage } from './usage.ts';

/** The CSV answer of the contract is at most this many characters (text(10_000_000)). */
export const MAX_CSV_CHARS = 10_000_000;
const OP_GT = Symbol.for('gt');

/** Invites that can still be accepted: not accepted, not expired. */
function pendingWhere(now: Date): WherePart {
  return { acceptedAt: null, expiresAt: { [OP_GT]: now } };
}

const ATTRIBUTES = ['id', 'actorType', 'actorId', 'action', 'objectType', 'objectId', 'envId', 'diff', 'source', 'at'] as const;

function tenantOf(ctx: RequestContext): NonNullable<RequestContext['tenant']> {
  if (ctx.tenant === null) throw new FoundationError('a company route runs in a tenant scope');
  return ctx.tenant;
}

@Controller()
export class AuditController {
  constructor(@Inject(HEAVY_READS) private readonly heavy: HeavyReads) {}

  @Route(orgsAudit, { action: 'audit.view' })
  async list(@Ctx() ctx: RequestContext<typeof orgsAudit>): Promise<unknown> {
    const { models, transaction } = tenantOf(ctx);
    const filters = auditWhere(ctx.query);
    if (ctx.query.format === 'csv') {
      if (ctx.query.cursor !== undefined) throw new ApiError('validation_failed', 'the CSV export has no pages', { field: 'query.cursor' });
      const tenant = tenantOf(ctx);
      const csv = await this.heavy.run('csv', tenant.orgId, ctx.now, () => this.#csv(ctx, filters));
      return new Reply(200, csv, 'text/csv');
    }
    const page = keysetQuery(decodeCursor(ctx.query.cursor), ctx.query.limit);
    const rows = await models.AuditLog.findAll({ where: page.where(filters), order: page.order, limit: page.limit, attributes: [...ATTRIBUTES], transaction });
    return toPage(
      rows,
      ctx.query.limit,
      (row) => ({ at: row.at, id: row.id }),
      (row) => ({
        id: row.id,
        actor_type: row.actorType,
        actor_id: row.actorId,
        action: row.action,
        object_type: row.objectType,
        object_id: row.objectId,
        env_id: row.envId,
        diff: row.diff,
        source: row.source,
        at: row.at.toISOString(),
      }),
    );
  }

  /** Every entry of the filters, newest first, in batches by the same keyset; refused when it would not fit into one answer. */
  async #csv(ctx: RequestContext<typeof orgsAudit>, filters: ReturnType<typeof auditWhere>): Promise<string> {
    const { models, transaction } = tenantOf(ctx);
    // Names of the current members (the policy of users shows only those); a token, the system and a former member stay without one.
    const members = await models.Membership.findAll({ attributes: ['userId'], transaction });
    const users = await models.User.findAll({ where: { id: members.map((m) => m.userId) }, attributes: ['id', 'name'], transaction });
    const names = new Map(users.map((u) => [u.id, u.name]));
    const chunks: string[] = [BOM, csvLine(AUDIT_CSV_COLUMNS)];
    let size = chunks.join('').length;
    let cursor: Cursor | undefined;
    for (;;) {
      const page = keysetQuery(cursor, MAX_PAGE_LIMIT);
      const rows = await models.AuditLog.findAll({ where: page.where(filters), order: page.order, limit: MAX_PAGE_LIMIT, attributes: [...ATTRIBUTES], transaction });
      for (const row of rows) {
        const line = auditCsvLine({
          at: row.at.toISOString(),
          actorType: row.actorType,
          actorId: row.actorId,
          actorName: row.actorType === 'user' && row.actorId !== null ? (names.get(row.actorId) ?? null) : null,
          source: row.source,
          action: row.action,
          objectType: row.objectType,
          objectId: row.objectId,
          envId: row.envId,
          diff: row.diff,
        });
        size += line.length;
        if (size > MAX_CSV_CHARS) throw new ApiError('limit_reached', 'the export is larger than one file can hold; narrow the period or the filters');
        chunks.push(line);
      }
      const last = rows.at(-1);
      if (rows.length < MAX_PAGE_LIMIT || last === undefined) break;
      cursor = { at: last.at, id: last.id };
    }
    return chunks.join('');
  }

  @Route(orgsUsage, { action: 'view' })
  async usage(@Ctx() ctx: RequestContext<typeof orgsUsage>): Promise<unknown> {
    const { models, transaction } = tenantOf(ctx);
    // One after another: the statements share the one transaction of the request.
    const members = await models.Membership.count({ transaction });
    const pendingInvites = await models.Invite.count({ where: pendingWhere(ctx.now), transaction });
    const services = await models.Service.count({ transaction });
    const checks = await models.Check.count({ transaction });
    const environments = await models.Environment.count({ transaction });
    return {
      members,
      pending_invites: pendingInvites,
      services,
      checks,
      environments,
      // There is no status page table yet (T-023 brings it): a company has none. Count them here when it lands.
      status_pages: 0,
    };
  }

  @Route(orgsExport, { action: 'org.export' })
  async export(@Ctx() ctx: RequestContext<typeof orgsExport>): Promise<Buffer> {
    const tenant = tenantOf(ctx);
    // One export per process at a time, and a cooldown per company (gate.ts).
    const { archive, files } = await this.heavy.run('export', tenant.orgId, ctx.now, () => exportCompany(tenant, ctx.now));
    // A read, but of everything the company has: the log says who took it and when.
    await ctx.audit.record({ action: 'orgs.export', objectType: 'org', objectId: tenant.orgId, after: { files: [...files], bytes: archive.length } });
    return archive;
  }
}

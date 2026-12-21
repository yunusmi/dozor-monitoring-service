// T3 agents: list, register (the token is answered once, only its SHA-256 is stored), remove, and what an agent found in its networks
// (T-252, onboarding O4). Who: `agents.list` and `agents.discoveries` are `view` (company reach: a member limited to some environments is
// refused centrally, whatever its environments, archived or not; an API token has no access), register and remove are `agents.manage`.
import { Controller, Inject } from '@nestjs/common';
import { agentsCreate, agentsDelete, agentsDiscoveries, agentsList, discoveryNetworksProblem, MAX_AGENT_DISCOVERIES } from '@dozor/contracts/agents';
import { issueToken } from '@dozor/crypto/tokens';
import { DbError } from '@dozor/database/client';
import { ApiError, Ctx, FoundationError, LOGGER, type Logger, type RequestContext, Route } from '../../app/index.ts';
import { AGENT_PARAMS } from './gateway.ts';
import { AgentIncidentConflict, closeRemoved, type RemovedReport } from './incidents.ts';
import { type AgentInstallSettings, installCommands } from './install.ts';
import type { AgentParams } from './params.ts';
import { AGENT_REGISTRY, type AgentRegistry } from './registry.ts';

/** The contract lists at most this many agents, so a company has at most this many. */
export const MAX_AGENTS = 1000;
export const INSTALL_SETTINGS = Symbol('dozor.agents.install');

const LISTED = ['id', 'name', 'version', 'envIds', 'lastSeenAt', 'ip', 'status'] as const;

interface AgentRow {
  readonly id: string;
  readonly name: string;
  readonly version: string | null;
  readonly envIds: string[];
  readonly lastSeenAt: Date | null;
  readonly ip: string | null;
  readonly status: 'online' | 'offline';
}

export function agentView(row: AgentRow) {
  return {
    id: row.id,
    name: row.name,
    version: row.version,
    env_ids: [...row.envIds],
    last_seen_at: row.lastSeenAt === null ? null : row.lastSeenAt.toISOString(),
    ip: row.ip,
    status: row.status,
  };
}

const auditOf = (row: Pick<AgentRow, 'id' | 'name' | 'envIds'>) => ({ id: row.id, name: row.name, env_ids: [...row.envIds] });

/** The constraint of the trigger check_env_refs on agents (migration 0003-95): an added environment unknown, repeated or archived. */
export const AGENT_ENV_REFS = 'agents_env_refs';

/**
 * A write of env_ids that the database refused because an environment is unknown or archived (23503 agents_env_refs, T-238) is the
 * same client error as the check before it (400 validation_failed on env_ids), never the generic 409 of a foreign key: the check reads
 * the environments under a share lock, so this is the guard behind it. Any other error goes through unchanged.
 */
export function unknownEnvOf(error: unknown): unknown {
  if (error instanceof DbError && error.code === 'foreign_key_violation' && error.constraint === AGENT_ENV_REFS) {
    return new ApiError('validation_failed', 'an environment does not exist', { field: 'env_ids' });
  }
  return error;
}

type CreateBody = RequestContext<typeof agentsCreate>['body'];
type AgentInstall = ReturnType<typeof installCommands>;

/** The networks the person allowed discovery in at registration (T-412, O4), or null: no consent, discovery stays off. */
export function discoveryOf(body: Pick<CreateBody, 'discovery'>): string[] | null {
  return body.discovery === undefined ? null : [...body.discovery.cidrs];
}

/**
 * The install commands of a new agent, with discovery only when the body carries the consent. A list the rule refuses (the contract
 * already did; this is the guard behind it) is the client error of the field, 400 validation_failed on `discovery`, never a 500.
 */
export function installOf(region: 'ru' | 'eu', body: Pick<CreateBody, 'name' | 'discovery'>, settings: AgentInstallSettings): AgentInstall {
  const discovery = discoveryOf(body);
  if (discovery !== null && discoveryNetworksProblem(discovery) !== null) {
    throw new ApiError('validation_failed', 'the discovery networks are refused', { field: 'discovery' });
  }
  return installCommands(region, body.name, settings, discovery);
}

type Tenant = NonNullable<RequestContext['tenant']>;

/**
 * Inserts the agent row in a savepoint: inside the scope a model call rejects with the error of Sequelize, which becomes a DbError only
 * at the boundary of the scope or of a savepoint (as deploys/link.ts). A refusal of the trigger (agents_env_refs) is then the 400 of
 * the check before it (unknownEnvOf); any other error goes through.
 */
export async function insertAgent(
  tenant: Pick<Tenant, 'models' | 'transaction' | 'savepoint'>,
  values: { readonly orgId: string; readonly name: string; readonly tokenHash: Buffer; readonly envIds: string[] },
): Promise<InstanceType<Tenant['models']['Agent']>> {
  return tenant.savepoint(() => tenant.models.Agent.create({ ...values }, { transaction: tenant.transaction })).catch((error: unknown) => {
    throw unknownEnvOf(error);
  });
}

function tenantOf(ctx: RequestContext): Tenant {
  if (ctx.tenant === null) throw new FoundationError('a company route runs in a tenant scope');
  return ctx.tenant;
}

@Controller()
export class AgentsController {
  constructor(
    @Inject(INSTALL_SETTINGS) private readonly install: AgentInstallSettings,
    @Inject(AGENT_REGISTRY) private readonly registry: AgentRegistry,
    @Inject(AGENT_PARAMS) private readonly params: AgentParams,
    @Inject(LOGGER) private readonly logger: Logger,
  ) {}

  @Route(agentsList)
  async list(@Ctx() ctx: RequestContext<typeof agentsList>): Promise<unknown> {
    const { models, transaction } = tenantOf(ctx);
    const rows = await models.Agent.findAll({ attributes: [...LISTED], order: [['createdAt', 'DESC'], ['id', 'DESC']], limit: MAX_AGENTS, transaction });
    return rows.map((row) => agentView(row));
  }

  /**
   * The agent's last list of discovered services, in one statement (one snapshot: the time and the items of the same list). 404 for an
   * agent that is not one of this company.
   */
  @Route(agentsDiscoveries)
  async discoveries(@Ctx() ctx: RequestContext<typeof agentsDiscoveries>): Promise<unknown> {
    const { query, orgId } = tenantOf(ctx);
    const rows = await query(
      `SELECT a.id, a.discovered_at, d.kind, d.host, d.port FROM agents a
         LEFT JOIN agent_discoveries d ON d.org_id = a.org_id AND d.agent_id = a.id
        WHERE a.org_id = $1 AND a.id = $2
        ORDER BY d.host, d.port, d.kind LIMIT $3`,
      [orgId, ctx.params.id, MAX_AGENT_DISCOVERIES],
    );
    const [first] = rows;
    if (first === undefined) throw new ApiError('not_found', 'no such agent');
    const at = first['discovered_at'];
    const items = rows.flatMap((row) => {
      const { kind, host, port } = row;
      return typeof kind === 'string' && typeof host === 'string' && typeof port === 'number' ? [{ kind, host, port }] : [];
    });
    return { agent_id: String(first['id']), discovered_at: at instanceof Date ? at.toISOString() : null, items };
  }

  @Route(agentsCreate)
  async create(@Ctx() ctx: RequestContext<typeof agentsCreate>): Promise<unknown> {
    const { models, transaction, orgId } = tenantOf(ctx);
    // Creations of one company one after another (the count below); FOR NO KEY UPDATE, never FOR UPDATE (see tokens.controller.ts).
    const org = await models.Org.findOne({ where: { id: orgId }, attributes: ['id', 'region'], transaction, lock: transaction.LOCK.NO_KEY_UPDATE });
    if (org === null) throw new ApiError('not_found', 'no such company');
    // The commands before the token and the row: a discovery list refused here (not expected past the contract) writes nothing.
    const install = installOf(org.region, ctx.body, this.install);
    if ((await models.Agent.count({ transaction })) >= MAX_AGENTS) throw new ApiError('limit_reached', `a company has at most ${MAX_AGENTS} agents`);
    const envIds = [...new Set(ctx.body.env_ids.map((id) => id.toLowerCase()))];
    // The environments named, locked: none of them can be deleted (or archived) before the agent is stored.
    const envs = await models.Environment.findAll({ where: { id: envIds }, attributes: ['id', 'archivedAt'], transaction, lock: transaction.LOCK.SHARE });
    if (envs.length !== envIds.length || envs.some((env) => env.archivedAt !== null)) {
      throw new ApiError('validation_failed', 'an environment does not exist', { field: 'env_ids' });
    }
    const issued = issueToken('agent');
    const row = await insertAgent(tenantOf(ctx), { orgId, name: ctx.body.name, tokenHash: issued.hash, envIds });
    const stored: AgentRow = { id: row.id, name: row.name, version: null, envIds, lastSeenAt: null, ip: null, status: 'offline' };
    // The consent to discovery is not stored with the agent (it lives in the command the customer runs); the audit keeps who gave it.
    await ctx.audit.record({ objectType: 'agent', objectId: row.id, after: { ...auditOf(stored), discovery: discoveryOf(ctx.body) } });
    // The only answer with the token (storeResponse false in the contract).
    return { agent: agentView(stored), token: issued.token.expose(), install };
  }

  @Route(agentsDelete)
  async remove(@Ctx() ctx: RequestContext<typeof agentsDelete>): Promise<undefined> {
    const { models, transaction, orgId, query } = tenantOf(ctx);
    const row = await models.Agent.findOne({ where: { id: ctx.params.id }, attributes: ['id', 'name', 'envIds'], transaction, lock: transaction.LOCK.UPDATE });
    if (row === null) throw new ApiError('not_found', 'no such agent');
    // Its open "agent unavailable" incidents close with it (core resolve, reason orphaned, no recovery message): with the row locked,
    // no offline judgement or reconnection of the agent runs meanwhile (both lock the row first).
    const actorId = ctx.principal.kind === 'user' ? ctx.principal.userId : null;
    let report: RemovedReport;
    try {
      report = await closeRemoved(query, orgId, row.id, actorId, this.params);
    } catch (error) {
      // Not expected with the rows locked; if it happens it is a lost race, answered as one (409, try again), never a 500.
      if (error instanceof AgentIncidentConflict) throw new ApiError('conflict', 'a concurrent change won, try again');
      throw error;
    }
    if (report.corrupt > 0) this.logger.warn('agents.removed_incidents_unreadable', { agentId: row.id, count: report.corrupt });
    await models.Agent.destroy({ where: { id: row.id }, transaction });
    await ctx.audit.record({ objectType: 'agent', objectId: row.id, before: auditOf(row) });
    // A live connection of the agent ends after the COMMIT (its token is gone with the row).
    const agentId = row.id;
    ctx.afterCommit(() => this.registry.disconnect(agentId, 'removed'));
    return undefined;
  }
}

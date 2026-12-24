// Checks of a service: list, one, create, change, delete, a test run without saving, and the checks that run nowhere (Q-62).
// Reading (`checks.view`, reach `objects`): the service and every check go through objectView with the environments of the company
// read in the request; a limited caller sees only checks with an environment in scope, and only those environments of their lists.
// Changing (`checks.manage`): canChange / tokenCanChange with the stored check and the stored environments of its service, read and
// locked in the transaction of the change (service first, then the check), checked before the secrets the check names are read. The
// test (`checks.test`) is create-shaped (core rbac.ts), bounded per caller and process (gate.ts), audited when it uses secrets, and
// probes outside the transaction of its request (app/probe-steps.ts, T-202). No answer of a check carries the heartbeat token: only
// GET /checks/{id}/heartbeat-url shows it, to people who may change the check, audited (T-209).
import { Controller, Inject, Optional } from '@nestjs/common';
import { checksCreate, checksDelete, checksGet, checksHeartbeatUrl, checksList, checksNotRunning, checksResults, checksRunNow, checksTest, checksUpdate, HEARTBEAT_PING_PREFIX, MAX_NOT_RUNNING } from '@dozor/contracts/checks';
import type { CheckVia } from '@dozor/core/config';
import { decrypt, encrypt } from '@dozor/crypto/envelope';
import type { Keyring } from '@dozor/crypto/keyring';
import { Secret as Hidden } from '@dozor/crypto/redact';
import { issueToken } from '@dozor/crypto/tokens';
import { uuidv7 } from '@dozor/database/client';
import type { JsonObject } from '@dozor/database/models/core';
import { ApiError, callerOf, Ctx, detached, FoundationError, KEYRING, LOGGER, type Logger, PROBE_SLOTS, type ProbeSlots, type RequestContext, Route } from '../../app/index.ts';
import { AGENT_COMMANDS, type AgentCommands, type CommandOutcome } from '../agents/commands.ts';
import { assertSees, listScope, tenantOf } from '../services/access.ts';
import { companyEnvIds, loadService, serialiseCompany, shareCompany, type StoredService } from '../services/store.ts';
import type { TokenAccess } from '../tokens/access.ts';
import { assertMayChangeCheck, callerScope, checkNotFound, checkObject, checkView as seeCheck, serviceEnvIdsOf, tokenAccessOf } from './access.ts';
import { TEST_RUNS, type TestRuns } from './gate.ts';
import { notRunningReason, runEnvIdsOf } from './not-running.ts';
import { resumeCloudRuns } from './pause.ts';
import { readResults } from './results.ts';
import { type AgentRun, RUN_NOW_CAPS, RUN_NOW_GATE, RunNowGate, runNowAnswer, runNowTimedOut } from './run-now.ts';
import {
  agentOfflineAnswer,
  agentTestProbe,
  PROBE_TOOLS,
  type ProbeTools,
  refusedAsCleartext,
  type TestDraft,
  runsFromTheCloud,
  TEST_DEFAULT_TIMEOUT_MS,
  TEST_MAX_TIMEOUT_MS,
  TEST_PROBE_CAPS,
  testProbe,
} from './probe.ts';
import { assertHeadersUsable, assertLimitedMayUse, lockReferenced, secretRefs, valuePlace, valuesForRun } from './secrets.ts';
import { plannedSslChecks, SSL_DEFAULTS } from './ssl.ts';
import { readCheckStats, type ShownCheck } from './stats.ts';
import { subjectOf } from '../services/summary.ts';
import { type CheckKind, countChecksOf, loadAgents, loadAllChecks, loadCloudPaused, loadCheck, loadChecksOf, loadServicesForReasons, type StoredCheck, type Tenant } from './store.ts';
import { agentIdsOf, checkAddresses, checkHeartbeat, checkHttpEndpoints, checkTiming, hostOrThrow, viaOf } from './validate.ts';
import { COUNT_SCAN_LIMIT, enforceLimits, subjectToLimits } from './unverified.ts';
import { checkAudit, checkLabel, checkView } from './view.ts';

/** The list of a service holds at most this many checks (contract), so a service has at most this many. */
export const MAX_CHECKS_PER_SERVICE = 1000;
/** At most this many checks are looked at for the not-running list; more and the answer says `truncated`. */
const NOT_RUNNING_SCAN = 20_000;

interface Fields {
  readonly kind: CheckKind;
  readonly config: JsonObject;
  readonly intervalS: number;
  readonly timeoutMs: number;
  readonly severity: 'warning' | 'critical';
  readonly runFrom: readonly string[];
  readonly envIds: readonly string[] | null;
  readonly flapN: number;
  readonly flapM: number;
  readonly minLocations: number;
}

/** JSON with the keys of every object sorted, so that two equal values in another key order compare equal. */
function canonical(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(canonical).join(',')}]`;
  if (isRecord(value)) {
    return `{${Object.keys(value)
      .sort()
      .map((key) => `${JSON.stringify(key)}:${canonical(value[key])}`)
      .join(',')}}`;
  }
  return JSON.stringify(value) ?? 'null';
}

/** Did the address, the interval, the locations or the environments of a check change (what the limits of unconfirmed domains judge). */
function reachChanged(stored: StoredCheck, fields: Fields): boolean {
  return (
    stored.intervalS !== fields.intervalS ||
    canonical(stored.config) !== canonical(fields.config) ||
    canonical(stored.runFrom) !== canonical(fields.runFrom) ||
    canonical(stored.envIds) !== canonical(fields.envIds)
  );
}

const lower = (ids: readonly string[] | null): string[] | null => (ids === null ? null : ids.map((id) => id.toLowerCase()));
const isRecord = (value: unknown): value is JsonObject => typeof value === 'object' && value !== null && !Array.isArray(value);

function asJson(value: unknown): JsonObject {
  if (!isRecord(value)) throw new FoundationError('a check config parsed by the contract is an object');
  return value;
}

/** An own list: every id once, each an environment of the service (live). */
function checkOwnEnvs(envIds: readonly string[] | null, service: StoredService, companyEnvIds: readonly string[]): void {
  if (envIds === null) return;
  const seen = new Set<string>();
  envIds.forEach((id, index) => {
    const field = `body.env_ids.${String(index)}`;
    if (seen.has(id)) throw new ApiError('validation_failed', 'an environment is named twice', { field });
    seen.add(id);
    if (!companyEnvIds.includes(id) || !service.envs.some((env) => env.envId === id)) throw new ApiError('validation_failed', 'not an environment of this service', { field });
  });
}

async function checkAgents(tenant: Tenant, runFrom: readonly string[]): Promise<void> {
  const ids = agentIdsOf(runFrom);
  const found = await loadAgents(tenant, ids);
  runFrom.forEach((location, index) => {
    if (location.startsWith('agent:') && !found.has(location.slice('agent:'.length).toLowerCase())) {
      throw new ApiError('validation_failed', 'not an agent of this company', { field: `body.run_from.${String(index)}` });
    }
  });
}

/** The draft of a test with the host a run uses (as core reads it), never the text as typed. `via`: where it runs from. */
function withNormalisedHost(draft: TestDraft, via: CheckVia = 'cloud'): TestDraft {
  const host = (value: string): string => hostOrThrow(value, via, 'body.config.host');
  switch (draft.kind) {
    case 'ssl':
      return { ...draft, config: { ...draft.config, host: host(draft.config.host) } };
    case 'tcp':
      return { ...draft, config: { ...draft.config, host: host(draft.config.host) } };
    case 'postgres':
      return { ...draft, config: { ...draft.config, host: host(draft.config.host) } };
    case 'redis':
      return { ...draft, config: { ...draft.config, host: host(draft.config.host) } };
    case 'kafka':
      return { ...draft, config: { ...draft.config, brokers: normalisedBrokers(draft.config.brokers, via) } };
    default:
      return draft;
  }
}

/** Brokers of a Kafka draft as a run reads them (checkAddresses): `host:port`, the host normalised, an IP address refused from the cloud. */
export function normalisedBrokers(brokers: readonly string[], via: CheckVia = 'cloud'): string[] {
  const normalised = checkAddresses('kafka', { brokers: [...brokers] }, via)['brokers'];
  if (!Array.isArray(normalised) || normalised.length !== brokers.length) throw new FoundationError('the brokers of a Kafka draft were not normalised');
  return normalised.map((broker) => {
    if (typeof broker !== 'string') throw new FoundationError('a normalised broker is host:port');
    return broker;
  });
}

/** Where a test run goes, for its audit record: the normalised host and port, or the URL. */
function testTarget(draft: TestDraft, baseUrl: string | null): string | null {
  switch (draft.kind) {
    case 'http':
      return baseUrl === null ? null : `${baseUrl.replace(/\/+$/u, '')}${draft.config.path}`;
    case 'ssl':
    case 'tcp':
    case 'postgres':
    case 'redis':
      return `${draft.config.host}:${String(draft.config.port)}`;
    case 'dns':
      return draft.config.name;
    case 'rabbitmq':
      return draft.config.mgmt_url;
    case 'kafka':
      return draft.config.brokers.join(',');
    case 'k8s':
      return draft.config.api_url;
    case 'node':
      return draft.config.url;
    case 'heartbeat':
      return null;
  }
}

/** Who holds a slot of the gate of test runs: the person (in any company), else the token. */
function callerKey(ctx: RequestContext): string {
  if (ctx.member !== null) return `user:${ctx.member.userId}`;
  const principal = ctx.principal;
  switch (principal.kind) {
    case 'user':
    case 'action_token':
      return `user:${principal.userId}`;
    case 'token':
      return `token:${principal.tokenId}`;
    case 'agent':
      return `agent:${principal.agentId}`;
    case 'path_token':
      return `path:${principal.objectId}`;
    case 'anonymous':
      return 'anonymous';
  }
}

@Controller()
export class NotRunningController {
  /** Q-62: checks that run nowhere, with the reason. Routed before `/checks/{id}`. */
  @Route(checksNotRunning)
  async notRunning(@Ctx() ctx: RequestContext<typeof checksNotRunning>): Promise<unknown> {
    const tenant = tenantOf(ctx);
    const envIds = await companyEnvIds(tenant);
    listScope(ctx, envIds);
    const checks = await loadAllChecks(tenant, NOT_RUNNING_SCAN + 1);
    // One statement for every service the checks belong to, with only what the reasons and the label need.
    const services = await loadServicesForReasons(tenant, [...new Set(checks.map((check) => check.serviceId))]);
    const agents = await loadAgents(tenant, [...new Set(checks.flatMap((check) => agentIdsOf(check.runFrom)))]);
    // T-353: checks whose cloud runs are paused (domain_revoked).
    const paused = await loadCloudPaused(tenant);
    const items: unknown[] = [];
    for (const check of checks.slice(0, NOT_RUNNING_SCAN)) {
      const service = services.get(check.serviceId);
      if (service === undefined) continue;
      const reason = notRunningReason(check, service, envIds, agents, paused.has(check.id));
      if (reason === null || !seeCheck(ctx, check.envIds, serviceEnvIdsOf(service), envIds).visible) continue;
      items.push({ id: check.id, kind: check.kind, name: checkLabel(check), service_id: service.id, service_name: service.name, reason });
    }
    return { items: items.slice(0, MAX_NOT_RUNNING), truncated: items.length > MAX_NOT_RUNNING || checks.length > NOT_RUNNING_SCAN };
  }
}

@Controller()
export class ChecksController {
  constructor(
    @Inject(KEYRING) private readonly keyring: Keyring,
    @Inject(LOGGER) private readonly logger: Logger,
    @Inject(PROBE_TOOLS) private readonly tools: ProbeTools,
    @Inject(TEST_RUNS) private readonly runs: TestRuns,
    @Inject(COUNT_SCAN_LIMIT) private readonly scanLimit: number,
    @Inject(PROBE_SLOTS) private readonly slots: ProbeSlots,
    // Optional so that code constructing the controller itself (imports/module.ts creators, which never run a check now) keeps working.
    @Optional() @Inject(RUN_NOW_GATE) private readonly runNowGate: RunNowGate = new RunNowGate(),
    // From the agents module (global); an application without it answers POST /checks/{id}/run with 503.
    @Optional() @Inject(AGENT_COMMANDS) private readonly commands?: AgentCommands,
  ) {}

  /**
   * The answer for one check as this caller sees it (only the environments in view of an own list). Never the heartbeat token. `token`:
   * the caller's token and its creator as `tokenAccessOf` read them in this request (null for a person).
   */
  private shown(ctx: RequestContext, check: StoredCheck, service: StoredService, envIds: readonly string[], token: TokenAccess | null): Record<string, unknown> {
    const view = seeCheck(ctx, check.envIds, serviceEnvIdsOf(service), envIds, token);
    return checkView(check, callerScope(ctx, token) === null ? null : view.envIds);
  }

  /**
   * A stored check and its service the caller sees, else a 404 (as if it did not exist), with the caller's token as `tokenAccessOf`
   * read it (null for a person), read once for the request. Locks: the service, then the check.
   */
  private async seen(
    ctx: RequestContext,
    tenant: Tenant,
    id: string,
    envIds: readonly string[],
    lock: 'none' | 'change' | 'delete',
  ): Promise<{ check: StoredCheck; service: StoredService; token: TokenAccess | null }> {
    const first = await loadCheck(tenant, id);
    if (first === null) throw checkNotFound();
    const service = await loadService(tenant, first.serviceId, lock === 'none' ? 'none' : 'change');
    const check = lock === 'none' ? first : await loadCheck(tenant, id, lock);
    if (service === null || check === null || check.serviceId !== service.id) throw checkNotFound();
    const token = await tokenAccessOf(ctx, tenant);
    if (!seeCheck(ctx, check.envIds, serviceEnvIdsOf(service), envIds, token).visible) throw checkNotFound();
    return { check, service, token };
  }

  @Route(checksList)
  async list(@Ctx() ctx: RequestContext<typeof checksList>): Promise<unknown> {
    const tenant = tenantOf(ctx);
    const envIds = await companyEnvIds(tenant);
    listScope(ctx, envIds);
    const service = await assertSees(ctx, tenant, await loadService(tenant, ctx.params.id.toLowerCase()), envIds, 'checks:write');
    const env = ctx.query.env?.toLowerCase();
    const token = await tokenAccessOf(ctx, tenant);
    const rows: { view: Record<string, unknown>; shown: ShownCheck }[] = [];
    for (const check of await loadChecksOf(tenant, [service.id])) {
      const view = seeCheck(ctx, check.envIds, serviceEnvIdsOf(service), envIds, token);
      // Every count and filter goes by what the caller sees: a check outside the scope is not there, `env` narrows the visible ones.
      if (!view.visible || (env !== undefined && !view.envIds.includes(env))) continue;
      // T-413: the stats of a row come from the environments it is shown in (the asked one, else every one the caller sees it in).
      rows.push({ view: checkView(check, callerScope(ctx, token) === null ? null : view.envIds), shown: { checkId: check.id, envIds: env === undefined ? view.envIds : [env] } });
    }
    // Results are for members only: a token (checks:write) gets no stats, writes do not imply reads (Q-58, T-413 review).
    if (subjectOf(ctx) === null) return rows.map((row) => row.view);
    const stats = await readCheckStats(tenant, rows.map((row) => row.shown), ctx.now);
    return rows.map((row) => {
      const s = stats.get(row.shown.checkId);
      return s === undefined ? row.view : { ...row.view, stats: s };
    });
  }

  @Route(checksGet)
  async get(@Ctx() ctx: RequestContext<typeof checksGet>): Promise<unknown> {
    const tenant = tenantOf(ctx);
    const envIds = await companyEnvIds(tenant);
    listScope(ctx, envIds);
    const { check, service, token } = await this.seen(ctx, tenant, ctx.params.id.toLowerCase(), envIds, 'none');
    return this.shown(ctx, check, service, envIds, token);
  }

  /**
   * The ping URL of a heartbeat, shown again from its encrypted copy (X5, Q-42, T-209). People only (the descriptor), who may change the
   * check: canChange with the stored check on both sides, as POST /checks/{id}/run, so a member limited to some environments must cover
   * every environment of the check (a ping marks the job alive in all of them). A check the caller does not see, or one that is not a
   * heartbeat, is 404. The audit entry (without the token) is written in the transaction of the answer, so a reveal that is not
   * recorded is never sent; the pipeline answers with Cache-Control: no-store and stores nothing for a key (the route takes none).
   */
  @Route(checksHeartbeatUrl)
  async heartbeatUrl(@Ctx() ctx: RequestContext<typeof checksHeartbeatUrl>): Promise<unknown> {
    const tenant = tenantOf(ctx);
    const envIds = await companyEnvIds(tenant);
    const { check, service } = await this.seen(ctx, tenant, ctx.params.id.toLowerCase(), envIds, 'none');
    const object = checkObject(check.envIds, serviceEnvIdsOf(service), envIds);
    await assertMayChangeCheck(ctx, tenant, 'checks.manage', { before: object, after: object }, envIds);
    if (check.kind !== 'heartbeat') throw new ApiError('not_found', 'not a heartbeat check');
    // The database keeps the hash and the envelope of every heartbeat together; one without its envelope is a broken row, not a 404.
    if (check.heartbeatTokenEnc === null) throw new FoundationError('a heartbeat check without the envelope of its token');
    await ctx.audit.record({ objectType: 'check', objectId: check.id, after: { kind: check.kind, service_id: check.serviceId } });
    const token = decrypt(this.keyring, { purpose: 'heartbeat-token', orgId: tenant.orgId, checkId: check.id }, check.heartbeatTokenEnc).expose();
    return { token, path: `${HEARTBEAT_PING_PREFIX}${token}` };
  }

  /**
   * The results of one check, only of the environments the caller sees of it (objectView: the environments of the check and of its
   * service, the scope of the caller, live ones only: an archived environment grants nothing). `env` narrows further; one that is
   * not in view gives an empty page, as the `env` of the list does, never another environment's data.
   */
  @Route(checksResults)
  async results(@Ctx() ctx: RequestContext<typeof checksResults>): Promise<unknown> {
    const tenant = tenantOf(ctx);
    const envIds = await companyEnvIds(tenant);
    listScope(ctx, envIds);
    const { check, service, token } = await this.seen(ctx, tenant, ctx.params.id.toLowerCase(), envIds, 'none');
    const shown = seeCheck(ctx, check.envIds, serviceEnvIdsOf(service), envIds, token).envIds;
    const env = ctx.query.env?.toLowerCase();
    return readResults(tenant, {
      checkId: check.id,
      // K4 (T-350): raw points of an SSL check carry the certificate of their stored details, days left counted on the request clock
      ssl: check.kind === 'ssl',
      envIds: env === undefined ? shown : shown.filter((id) => id === env),
      from: ctx.query.from === undefined ? undefined : new Date(ctx.query.from),
      to: ctx.query.to === undefined ? undefined : new Date(ctx.query.to),
      now: ctx.now,
      step: ctx.query.step,
      cursor: ctx.query.cursor,
      limit: ctx.query.limit,
    });
  }

  /**
   * Everything a saved check must satisfy beyond its contract; the config comes back with its hosts normalised. Called only after
   * canChange allowed the change (and checkOwnEnvs passed): a caller who may not save learns nothing of the secrets it names.
   */
  private async validated(ctx: RequestContext, tenant: Tenant, fields: Fields, service: StoredService, envIds: readonly string[], stored: StoredCheck | null): Promise<Fields> {
    await checkAgents(tenant, fields.runFrom);
    const via = viaOf(fields.runFrom);
    const config = checkAddresses(fields.kind, fields.config, via);
    if (fields.kind === 'heartbeat') checkHeartbeat(config, ctx.now.getTime());
    else checkTiming(fields);
    const runEnvIds = runEnvIdsOf({ envIds: fields.envIds }, service, envIds);
    if (fields.kind === 'http') checkHttpEndpoints(config, service.envs, runEnvIds, via);
    // The secrets it names: locked FOR SHARE, of the right type; Q-58 for a limited caller on what is new (a reference, or an
    // environment it now runs in); header values usable in every environment it runs in.
    const refs = secretRefs(config);
    const secrets = await lockReferenced(tenant, fields.kind, refs);
    const before = new Set(stored === null ? [] : secretRefs(stored.config).map((ref) => ref.name));
    const storedRun = stored === null ? [] : runEnvIdsOf(stored, service, envIds);
    const widened = runEnvIds.some((id) => !storedRun.includes(id));
    assertLimitedMayUse(callerScope(ctx), widened ? refs : refs.filter((ref) => !before.has(ref.name)), secrets, runEnvIds);
    await assertHeadersUsable(tenant, this.keyring, this.logger, refs, secrets, runEnvIds);
    return { ...fields, config };
  }

  /** The SSL checks the https hosts of a saved HTTP check need (ssl.ts), each one a change of its own through canChange and audited. */
  private async addSslChecks(ctx: RequestContext, tenant: Tenant, http: StoredCheck, service: StoredService, envIds: readonly string[]): Promise<void> {
    if (http.kind !== 'http') return;
    const { models, transaction, orgId } = tenant;
    const existing = await loadChecksOf(tenant, [service.id]);
    const plans = plannedSslChecks(service, runEnvIdsOf(http, service, envIds), viaOf(http.runFrom), existing);
    if (existing.length + plans.length > MAX_CHECKS_PER_SERVICE) throw new ApiError('limit_reached', `a service has at most ${String(MAX_CHECKS_PER_SERVICE)} checks`);
    for (const plan of plans) {
      await assertMayChangeCheck(ctx, tenant, 'checks.manage', { before: 'new', after: checkObject(plan.envIds, serviceEnvIdsOf(service), envIds) }, envIds);
      // The SSL check of an https host is a check of that host too: it counts and is judged as any other (Q-06).
      await enforceLimits(tenant, { kind: 'ssl', config: { host: plan.host }, runFrom: http.runFrom, envIds: plan.envIds, intervalS: http.intervalS }, service, envIds, null, this.scanLimit);
      const row = await models.Check.create(
        {
          orgId,
          serviceId: service.id,
          kind: 'ssl',
          config: { host: plan.host, port: plan.port, ...SSL_DEFAULTS },
          intervalS: http.intervalS,
          timeoutMs: http.timeoutMs,
          severity: 'critical',
          runFrom: [...http.runFrom],
          envIds: [...plan.envIds],
          flapN: http.flapN,
          flapM: http.flapM,
          minLocations: http.minLocations,
        },
        { transaction },
      );
      const created = await loadCheck(tenant, row.id);
      if (created === null) throw new FoundationError('a check written in this transaction is missing');
      await ctx.audit.record({ action: 'checks.sslAuto', objectType: 'check', objectId: created.id, after: checkAudit(created) });
    }
  }

  @Route(checksCreate)
  async create(@Ctx() ctx: RequestContext<typeof checksCreate>): Promise<unknown> {
    const tenant = tenantOf(ctx);
    const { models, transaction, orgId } = tenant;
    // Parents of the insert: the company (KEY SHARE), its environments (KEY SHARE), the service (NO KEY UPDATE, as the trigger does).
    // A check subject to the limits of unconfirmed domains (Q-06) takes the company row NO KEY UPDATE instead, before the service (the
    // order of backend.md): two saves of one company never both pass the count of the other unconfirmed checks.
    if (ctx.body.kind !== 'heartbeat' && subjectToLimits({ kind: ctx.body.kind, runFrom: ctx.body.run_from })) await serialiseCompany(tenant);
    else await shareCompany(tenant);
    const envIds = await companyEnvIds(tenant, true);
    const service = await assertSees(ctx, tenant, await loadService(tenant, ctx.params.id.toLowerCase(), 'change'), envIds, 'checks:write');
    if ((await countChecksOf(tenant, service.id)) >= MAX_CHECKS_PER_SERVICE) {
      throw new ApiError('limit_reached', `a service has at most ${String(MAX_CHECKS_PER_SERVICE)} checks`);
    }
    const body = ctx.body;
    const asked: Fields =
      body.kind === 'heartbeat'
        ? { kind: body.kind, config: asJson(body.config), intervalS: 30, timeoutMs: 5000, severity: body.severity, runFrom: [], envIds: lower(body.env_ids), flapN: 2, flapM: 3, minLocations: 1 }
        : {
            kind: body.kind,
            config: asJson(body.config),
            intervalS: body.interval_s,
            timeoutMs: body.timeout_ms,
            severity: body.severity,
            runFrom: body.run_from,
            envIds: lower(body.env_ids),
            flapN: body.flap_n,
            flapM: body.flap_m,
            minLocations: body.min_locations,
          };
    // canChange before anything that reads secrets (their names and types): a caller who may not save the check probes nothing.
    checkOwnEnvs(asked.envIds, service, envIds);
    await assertMayChangeCheck(ctx, tenant, 'checks.manage', { before: 'new', after: checkObject(asked.envIds, serviceEnvIdsOf(service), envIds) }, envIds);
    const fields = await this.validated(ctx, tenant, asked, service, envIds, null);
    await enforceLimits(tenant, fields, service, envIds, null, this.scanLimit);

    const id = uuidv7(ctx.now.getTime());
    let heartbeat: { heartbeatTokenHash: Buffer; heartbeatTokenEnc: Buffer } | null = null;
    if (fields.kind === 'heartbeat') {
      const issued = issueToken('heartbeat');
      heartbeat = { heartbeatTokenHash: issued.hash, heartbeatTokenEnc: encrypt(this.keyring, { purpose: 'heartbeat-token', orgId, checkId: id }, new Hidden(issued.token.expose())) };
    }
    await models.Check.create(
      {
        orgId,
        id,
        serviceId: service.id,
        kind: fields.kind,
        config: fields.config,
        severity: fields.severity,
        runFrom: [...fields.runFrom],
        envIds: fields.envIds === null ? null : [...fields.envIds],
        ...(fields.kind === 'heartbeat'
          ? (heartbeat ?? {})
          : { intervalS: fields.intervalS, timeoutMs: fields.timeoutMs, flapN: fields.flapN, flapM: fields.flapM, minLocations: fields.minLocations }),
      },
      { transaction },
    );
    const created = await loadCheck(tenant, id);
    if (created === null) throw new FoundationError('a check written in this transaction is missing');
    await ctx.audit.record({ objectType: 'check', objectId: created.id, after: checkAudit(created) });
    await this.addSslChecks(ctx, tenant, created, service, envIds);
    return this.shown(ctx, created, service, envIds, await tokenAccessOf(ctx, tenant));
  }

  @Route(checksUpdate)
  async update(@Ctx() ctx: RequestContext<typeof checksUpdate>): Promise<unknown> {
    const tenant = tenantOf(ctx);
    const { models, transaction } = tenant;
    // A change of what a check reaches or how often it runs is judged against the limits of unconfirmed domains (Q-06): the company
    // row first (NO KEY UPDATE), before the service and the check, so that two saves of one company cannot both pass the count.
    const body = ctx.body;
    const locked = body.kind !== 'heartbeat' && (body.config !== undefined || body.interval_s !== undefined || body.run_from !== undefined || body.env_ids !== undefined);
    if (locked) await serialiseCompany(tenant);
    const envIds = await companyEnvIds(tenant, true);
    const { check: stored, service, token } = await this.seen(ctx, tenant, ctx.params.id.toLowerCase(), envIds, 'change');
    if (body.kind !== stored.kind) throw new ApiError('validation_failed', 'the kind of a check does not change', { field: 'body.kind' });
    const envList = body.env_ids === undefined ? stored.envIds : lower(body.env_ids);
    const merged: Fields =
      body.kind === 'heartbeat'
        ? { ...stored, config: body.config === undefined ? stored.config : asJson(body.config), severity: body.severity ?? stored.severity, envIds: envList }
        : {
            ...stored,
            config: body.config === undefined ? stored.config : asJson(body.config),
            intervalS: body.interval_s ?? stored.intervalS,
            timeoutMs: body.timeout_ms ?? stored.timeoutMs,
            severity: body.severity ?? stored.severity,
            runFrom: body.run_from ?? stored.runFrom,
            envIds: envList,
            flapN: body.flap_n ?? stored.flapN,
            flapM: body.flap_m ?? stored.flapM,
            minLocations: body.min_locations ?? stored.minLocations,
          };
    if (merged.flapN > merged.flapM) throw new ApiError('validation_failed', 'flap_n must not exceed flap_m', { field: 'body.flap_n' });
    // canChange before anything that reads secrets (their names and types): a caller who may not save the check probes nothing.
    checkOwnEnvs(merged.envIds, service, envIds);
    const svcEnvs = serviceEnvIdsOf(service);
    await assertMayChangeCheck(ctx, tenant, 'checks.manage', { before: checkObject(stored.envIds, svcEnvs, envIds), after: checkObject(merged.envIds, svcEnvs, envIds) }, envIds);
    const fields = await this.validated(ctx, tenant, merged, service, envIds, stored);
    // What it reaches, how often, or where from changed: judged again (the other checks of the company are counted without this one).
    const reach = locked && reachChanged(stored, fields);
    if (reach) await enforceLimits(tenant, fields, service, envIds, stored.id, this.scanLimit);
    await models.Check.update(
      {
        config: fields.config,
        severity: fields.severity,
        envIds: fields.envIds === null ? null : [...fields.envIds],
        ...(fields.kind === 'heartbeat'
          ? {}
          : { intervalS: fields.intervalS, timeoutMs: fields.timeoutMs, runFrom: [...fields.runFrom], flapN: fields.flapN, flapM: fields.flapM, minLocations: fields.minLocations }),
      },
      { where: { id: stored.id }, transaction },
    );
    const after = await loadCheck(tenant, stored.id);
    if (after === null) throw new FoundationError('a check written in this transaction is missing');
    await ctx.audit.record({ objectType: 'check', objectId: stored.id, before: checkAudit(stored), after: checkAudit(after) });
    // A paused check (T-353) the limits allowed as saved now is not over them any more: its cloud runs resume (audited, cause check_saved).
    // Judged only when the reach changed, under the company row; any other save leaves the pause as it is.
    if (reach) await resumeCloudRuns(tenant, ctx.audit, [stored.id], { cause: 'check_saved' });
    // The SSL checks of the https hosts are judged against the limits, so only when the reach changed (and the company row is held).
    if (reach) await this.addSslChecks(ctx, tenant, after, service, envIds);
    return this.shown(ctx, after, service, envIds, token);
  }

  @Route(checksDelete)
  async remove(@Ctx() ctx: RequestContext<typeof checksDelete>): Promise<undefined> {
    const tenant = tenantOf(ctx);
    const { models, transaction } = tenant;
    const envIds = await companyEnvIds(tenant);
    const { check, service } = await this.seen(ctx, tenant, ctx.params.id.toLowerCase(), envIds, 'delete');
    await assertMayChangeCheck(ctx, tenant, 'checks.manage', { before: checkObject(check.envIds, serviceEnvIdsOf(service), envIds), after: 'deleted' }, envIds);
    await models.Check.destroy({ where: { id: check.id }, transaction });
    await ctx.audit.record({ objectType: 'check', objectId: check.id, before: checkAudit(check) });
    return undefined;
  }

  /**
   * Runs the stored check once now on the agents it runs from (T-253, run-now.ts). Step 1 (this handler, in the transaction): the check
   * as the caller sees it (404 otherwise), the rights to change it, its agents of this company, the limits, the audit entry. Step 2,
   * after the COMMIT and with no transaction held: every agent is asked through AGENT_COMMANDS (this process, else the process holding
   * its connection). Step 3 answers 202 when one got it, else the error of runNowAnswer.
   */
  @Route(checksRunNow)
  async runNow(@Ctx() ctx: RequestContext<typeof checksRunNow>): Promise<unknown> {
    const tenant = tenantOf(ctx);
    const envIds = await companyEnvIds(tenant);
    const { check, service } = await this.seen(ctx, tenant, ctx.params.id.toLowerCase(), envIds, 'none');
    const object = checkObject(check.envIds, serviceEnvIdsOf(service), envIds);
    await assertMayChangeCheck(ctx, tenant, 'checks.manage', { before: object, after: object }, envIds);
    const named = agentIdsOf(check.runFrom);
    if (named.length === 0) throw new ApiError('invalid_state', 'only a check that runs on an agent can be run now; the cloud runs it on its schedule');
    const commands = this.commands;
    if (commands === undefined) throw new ApiError('unavailable', 'running a check now is not available');
    // Only agents of this company (the tenant scope): a removed agent named in run_from is left out.
    const found = await loadAgents(tenant, named);
    const agents = named.filter((id) => found.has(id));
    if (agents.length === 0) throw new ApiError('invalid_state', 'the agents of this check were removed');
    // Refused here (429) before anything is counted or written; the slot itself is taken at the end of step 1.
    this.slots.check(RUN_NOW_CAPS, tenant.orgId, callerOf(ctx.principal));
    this.runNowGate.check(callerKey(ctx), tenant.orgId, ctx.now.getTime());
    await ctx.audit.record({ objectType: 'check', objectId: check.id, after: { agent_ids: agents } });
    const orgId = tenant.orgId;
    const ask = async (agentId: string): Promise<AgentRun> => {
      let outcome: CommandOutcome;
      try {
        outcome = await commands.runNow(orgId, agentId, check.id);
      } catch (error) {
        // The store of this process failed while building the agent's config.sync: this agent is not known to have it.
        this.logger.error('checks.run_now_failed', error);
        outcome = 'unreachable';
      }
      return { agent_id: agentId, outcome };
    };
    return detached<AgentRun[]>({
      caps: RUN_NOW_CAPS,
      probe: () => Promise.all(agents.map(ask)),
      settle: { kind: 'transaction', run: (end) => Promise.resolve(end.kind === 'done' ? runNowAnswer(end.value) : runNowTimedOut()) },
    });
  }

  /**
   * A test run in the steps of app/probe-steps.ts (T-202): this handler is step 1 (rights, the secrets read, the audit entry) and answers
   * `testProbe(...)`; the pipeline commits, runs the probe with no transaction or connection held under TEST_PROBE_CAPS, then reads the
   * rights of the caller again and answers. The gate (gate.ts) bounds step 1 per caller and per process and refuses the rest at once,
   * before any work of the request.
   */
  @Route(checksTest)
  async test(@Ctx() ctx: RequestContext<typeof checksTest>): Promise<unknown> {
    return this.runs.run(callerKey(ctx), () => this.runTestOf(ctx));
  }

  private async runTestOf(ctx: RequestContext<typeof checksTest>): Promise<unknown> {
    const tenant = tenantOf(ctx);
    const envIds = await companyEnvIds(tenant);
    const draft = ctx.body;
    const envId = draft.env_id.toLowerCase();
    if (!envIds.includes(envId)) throw new ApiError('validation_failed', 'not an environment of this company', { field: 'body.env_id' });
    let service: StoredService | null = null;
    if (draft.service_id !== undefined) service = await assertSees(ctx, tenant, await loadService(tenant, draft.service_id.toLowerCase()), envIds, 'checks:write');
    else if (draft.kind === 'http') throw new ApiError('validation_failed', 'an HTTP check is tested against the address of its service', { field: 'body.service_id' });
    // core rbac.ts: `{ before: 'new', after: draft }`, the draft in the one environment of the run, beside the stored environments of
    // its service (or only that environment for a draft without a service).
    await assertMayChangeCheck(ctx, tenant, 'checks.test', { before: 'new', after: { kind: 'check', envIds: [envId], serviceEnvIds: service === null ? [envId] : serviceEnvIdsOf(service) } }, envIds);

    if (draft.kind === 'heartbeat') {
      // Nothing to run: a heartbeat is passive. The test says whether the schedule can fire.
      checkHeartbeat(asJson(draft.config), ctx.now.getTime());
      return { ok: true, status: null, latency_ms: null, phases: { dns: null, tcp: null, tls: null, ttfb: null }, body_preview: null, assertions: [{ name: 'schedule', ok: true }], error: null };
    }
    // T-410: a test through an agent runs on the agent (`check.test`), never from the cloud.
    if (draft.run_from.startsWith('agent:')) return this.agentTestOf(ctx, tenant, draft, envId, service);
    if (!runsFromTheCloud(draft.kind)) throw new ApiError('invalid_state', 'this kind of check cannot be tested from the cloud yet', { field: 'body.kind' });
    const timeoutMs = draft.timeout_ms ?? TEST_DEFAULT_TIMEOUT_MS;
    if (timeoutMs > TEST_MAX_TIMEOUT_MS) throw new ApiError('validation_failed', `a test runs at most ${String(TEST_MAX_TIMEOUT_MS)} ms`, { field: 'body.timeout_ms' });
    // A run that will probe and that the probe caps would refuse at the end of step 1 is refused now, before any secret is read or
    // decrypted for it. A heartbeat and the refusals above never probe and never wait for a slot.
    this.slots.check(TEST_PROBE_CAPS, tenant.orgId, callerOf(ctx.principal));

    const config = checkAddresses(draft.kind, asJson(draft.config), 'cloud');
    let baseUrl: string | null = null;
    if (draft.kind === 'http') {
      const env = service?.envs.find((e) => e.envId === envId);
      if (env === undefined || env.baseUrl === null) throw new ApiError('validation_failed', 'the service has no address in this environment', { field: 'body.env_id' });
      if (env.addressVia === 'agent') throw new ApiError('invalid_state', 'an address that only an agent may use is not checked from the cloud', { field: 'body.run_from' });
      checkHttpEndpoints(config, [env], [envId], 'cloud');
      baseUrl = env.baseUrl;
    }
    const refs = secretRefs(config);
    const secrets = await lockReferenced(tenant, draft.kind, refs);
    assertLimitedMayUse(callerScope(ctx), refs, secrets, [envId]);
    // Q-86 (interim: refuse, as the worker): a credential that would cross the internet in clear text is refused here, before any
    // value is decrypted and before anything is resolved or dialled. Nothing is sent, so nothing is audited.
    const cleartext = refusedAsCleartext(draft, baseUrl);
    if (cleartext !== null) return cleartext;
    const values = await valuesForRun(tenant, this.keyring, this.logger, refs, secrets, envId);
    // The normalised host is what runs (as core reads it), never the text as typed.
    const run = withNormalisedHost(draft);
    if (refs.length > 0) {
      // A run that sends secret values somewhere is audited: what, where, in which environment, and the names of the secrets it
      // references (never the values). The key is `references`: a key naming a secret is redacted by the recorder as a whole.
      await ctx.audit.record({
        action: 'checks.test',
        objectType: 'check',
        envId,
        after: { kind: run.kind, target: testTarget(run, baseUrl), env_id: envId, references: [...new Set(refs.map((ref) => ref.name))].sort() },
      });
    }
    // The audit entry above is committed before the probe sends anything (step 1 ends with this answer).
    return testProbe(this.tools, { draft: run, baseUrl, timeoutMs, secrets: values });
  }

  /**
   * A test through an agent (T-410): the agent of this company named in run_from runs the draft once (`check.test`, agents/
   * check-test.ts) in the steps of the cloud test (rights and secrets checked, audited when it uses secrets, run with no transaction
   * held). Addresses are judged as for a check through an agent (private addresses allowed; the agent's own networks decide). No
   * secret value is read or decrypted here: the names must be secrets of the company with a value for the environment (and a limited
   * caller may use them, Q-58), the agent uses the values it holds. An agent judged offline is answered at once with
   * `agent_offline` (nothing sent, nothing audited); the rest is in agentTestAnswer.
   */
  private async agentTestOf(
    ctx: RequestContext<typeof checksTest>,
    tenant: Tenant,
    draft: Exclude<TestDraft, { readonly kind: 'heartbeat' }>,
    envId: string,
    service: StoredService | null,
  ): Promise<unknown> {
    const timeoutMs = draft.timeout_ms ?? TEST_DEFAULT_TIMEOUT_MS;
    if (timeoutMs > TEST_MAX_TIMEOUT_MS) throw new ApiError('validation_failed', `a test runs at most ${String(TEST_MAX_TIMEOUT_MS)} ms`, { field: 'body.timeout_ms' });
    const agentId = draft.run_from.slice('agent:'.length).toLowerCase();
    // Only an agent of this company (the tenant scope): another company's agent is the same as none. An agent runs checks only in its
    // own environments (its config.sync), so a test in another one is refused as well.
    const agent = await tenant.models.Agent.findOne({ where: { id: agentId }, attributes: ['id', 'status', 'envIds'], transaction: tenant.transaction });
    if (agent === null) throw new ApiError('validation_failed', 'not an agent of this company', { field: 'body.run_from' });
    if (!agent.envIds.some((id) => id.toLowerCase() === envId)) throw new ApiError('validation_failed', 'the agent does not run checks in this environment', { field: 'body.env_id' });
    const commands = this.commands;
    if (commands === undefined) throw new ApiError('unavailable', 'a test through an agent is not available');
    this.slots.check(TEST_PROBE_CAPS, tenant.orgId, callerOf(ctx.principal));

    const config = checkAddresses(draft.kind, asJson(draft.config), 'agent');
    let baseUrl: string | null = null;
    if (draft.kind === 'http') {
      const env = service?.envs.find((e) => e.envId === envId);
      if (env === undefined || env.baseUrl === null) throw new ApiError('validation_failed', 'the service has no address in this environment', { field: 'body.env_id' });
      checkHttpEndpoints(config, [env], [envId], 'agent');
      baseUrl = env.baseUrl;
    }
    const refs = secretRefs(config);
    const secrets = await lockReferenced(tenant, draft.kind, refs);
    assertLimitedMayUse(callerScope(ctx), refs, secrets, [envId]);
    for (const ref of refs) {
      const secret = secrets.get(ref.name);
      if (secret === undefined || valuePlace(secret, envId) === undefined) throw new ApiError('validation_failed', 'the secret has no value for this environment', { field: ref.path });
    }
    if (agent.status !== 'online') return agentOfflineAnswer();
    const run = withNormalisedHost(draft, 'agent');
    if (refs.length > 0) {
      // As the cloud test: what, where, in which environment, the names of the secrets (never values), and the agent that uses them.
      await ctx.audit.record({
        action: 'checks.test',
        objectType: 'check',
        envId,
        after: { kind: run.kind, target: testTarget(run, baseUrl), env_id: envId, agent_id: agentId, references: [...new Set(refs.map((ref) => ref.name))].sort() },
      });
    }
    return agentTestProbe(commands, { orgId: tenant.orgId, agentId, request: { kind: run.kind, config: run.config, envId, baseUrl, timeoutMs } });
  }
}

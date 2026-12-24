// Incidents (T-055, T-233): list, one incident with its timeline and alerts, manual creation, ack, resolve (with the release of the
// incidents absorbed into it), manual escalation, notes, postmortem. See README.md.
// Reading (`incidents.view`, reach `objects`): viewScope with the environments of the company read in the request; the list filters by
// it, one incident goes through objectView and is a 404 when not visible. Changing (lock.ts): company KEY SHARE, the token and its
// creator SHARE, incident FOR NO KEY UPDATE, a 404 when not visible, canChange / tokenCanChange, then core decides and ONE conditional
// UPDATE writes it; audited in the same transaction. Idempotency-Key replays are the pipeline's; a repeat without a key is a no-change
// of core (same answer, nothing written).
import { Controller, Inject, Optional } from '@nestjs/common';
import {
  incidentsAck,
  incidentsCreate,
  incidentsEscalate,
  incidentsGet,
  incidentsList,
  incidentsNote,
  incidentsPostmortemDraft,
  incidentsPostmortemGet,
  incidentsPostmortemPut,
  incidentsResolve,
  incidentsSnooze,
  incidentsStatusPage,
  MAX_ALERTS,
} from '@dozor/contracts/incidents';
import { IncidentStatus, Severity } from '@dozor/contracts/common';
import { type AiProviders, INTERIM_AI_PARAMS } from '@dozor/contracts/incidents/ai';
import type { Incident } from '@dozor/core/incidents';
import { uuidv7 } from '@dozor/database/client';
import { ApiError, callerOf, Ctx, detached, FoundationError, LOGGER, type Logger, PROBE_SLOTS, type ProbeSlots, type RequestContext, Route } from '../../app/index.ts';
import { AI_PROVIDERS, aiState } from '../ai/providers.ts';
import { aiUnavailable, DRAFT_CAPS, draftAudit, draftInput, draftTooSoon, draftView, runDraft, stampDraft } from './draft.ts';
import { tenantOf } from '../services/access.ts';
import { companyEnvIds } from '../services/store.ts';
import { evictSnapshots } from '../public/pages.ts';
import { REALTIME, type Realtime } from '../ws/module.ts';
import type { PushAction } from '../push/authenticator.ts';
import {
  type Actor,
  ALERTED_ACCESS_PARAMS,
  alertedAsk,
  assertMayCreate,
  assertMayPublish,
  callerTokenAccess,
  assertOwnIncident,
  assertScopeAlive,
  type IncidentAction,
  incidentNotFound,
  incidentView as seeIncident,
  listScope,
  placeOf,
  sightOf,
  userOf,
} from './access.ts';
import { applyAck, applyResolve, type ActionOutcome } from './actions.ts';
import { INTERIM_MANUAL_PARAMS, type ManualOutcome, manualEscalate, type Query } from './escalate.ts';
import { INTERIM_MANUAL_OPEN_PARAMS, openManual, readNewPlace, serialiseOpenings } from './open.ts';
import { type Locked, lockedForChange, lockForChange } from './lock.ts';
import { listIncidents, readAlerts, readEvents, readIncident } from './reads.ts';
import { releaseAbsorbed } from './release.ts';
import { eventView, incidentAudit, incidentView, type Row } from './rows.ts';
import { snoozeIncident } from './snooze.ts';
import { assertPublishable, INCIDENT_PAGE_PARAMS, publishIncidentUpdate, targetPages } from './status-page.ts';

type Tenant = ReturnType<typeof tenantOf>;

const iso = (value: unknown): string | null => (value instanceof Date ? value.toISOString() : null);

@Controller()
export class IncidentsController {
  constructor(
    @Inject(LOGGER) private readonly logger: Logger,
    @Inject(REALTIME) private readonly realtime: Realtime,
    @Inject(PROBE_SLOTS) private readonly slots: ProbeSlots,
    // The AI module (modules/ai); an app without it has no AI (every company: not_configured).
    @Optional() @Inject(AI_PROVIDERS) private readonly ai: AiProviders | null = null,
  ) {}

  @Route(incidentsList)
  async list(@Ctx() ctx: RequestContext<typeof incidentsList>): Promise<unknown> {
    const tenant = tenantOf(ctx);
    const envIds = await companyEnvIds(tenant);
    const scope = listScope(ctx, envIds);
    const ai = await aiState(tenant.query, tenant.orgId, this.ai);
    const { query: q } = ctx;
    // A limited member also gets the incidents of live environments they were paged about (T-471), as GET one shows them.
    const ask = scope === null ? null : alertedAsk(ctx, ALERTED_ACCESS_PARAMS);
    const found = await listIncidents(tenant.query, tenant.orgId, {
      envIds: scope,
      alerted: ask === null ? null : { ...ask, envIds },
      limit: q.limit,
      ...(q.cursor === undefined ? {} : { cursor: q.cursor }),
      ...(q.status === undefined ? {} : { status: q.status }),
      ...(q.env === undefined ? {} : { env: q.env }),
      ...(q.service === undefined ? {} : { service: q.service }),
      ...(q.assignee === undefined ? {} : { assignee: q.assignee }),
      ...(q.from === undefined ? {} : { from: q.from }),
    });
    return { items: found.rows.map((row) => incidentView(row, ai.availability)), next_cursor: found.next };
  }

  @Route(incidentsGet)
  async get(@Ctx() ctx: RequestContext<typeof incidentsGet>): Promise<unknown> {
    const tenant = tenantOf(ctx);
    const envIds = await companyEnvIds(tenant);
    const scope = listScope(ctx, envIds);
    const { row, shown } = await this.seen(ctx, tenant, ctx.params.id.toLowerCase(), envIds);
    const id = String(row['id']);
    // Per-environment child data goes by objectView().envIds for a limited caller (an incident lies in one environment).
    const childVisible = scope === null || shown.includes(String(row['env_id']));
    const events = childVisible ? await readEvents(tenant.query, tenant.orgId, id, ctx.query.events_cursor, ctx.query.events_limit) : { rows: [], next: null };
    const alerts = childVisible ? await readAlerts(tenant.query, tenant.orgId, id, MAX_ALERTS) : [];
    const ai = await aiState(tenant.query, tenant.orgId, this.ai);
    return {
      ...incidentView(row, ai.availability),
      events: events.rows.map(eventView),
      events_next_cursor: events.next,
      alerts: alerts.map((a) => ({ check_id: a['check_id'], first_at: iso(a['first_at']), last_at: iso(a['last_at']), count: a['count'] })),
    };
  }

  @Route(incidentsAck)
  async ack(@Ctx() ctx: RequestContext<typeof incidentsAck>): Promise<unknown> {
    return this.transition(ctx, 'incidents.ack', (q, orgId, incident, actor, now) => applyAck(q, orgId, incident, userOf(actor), now, uuidv7, actor.eventActorId));
  }

  /**
   * A manual resolve. When it resolves the incident now, the incidents absorbed into it (Q-31 absorb_own) are released in the same
   * transaction (release.ts says why they are not resolved with it): locked after the root, in id order, each audited and published.
   */
  @Route(incidentsResolve)
  async resolve(@Ctx() ctx: RequestContext<typeof incidentsResolve>): Promise<unknown> {
    const tenant = tenantOf(ctx);
    return this.transition(ctx, 'incidents.resolve', async (q, orgId, incident, actor, now) => {
      // The event actor, not userOf(actor): a resolve names its actor in the `resolved` event only (an API token: the token, Q-100
      // interim, as every event of a token). core `resolve` never writes acked_by, also with ackOnResolve `set_resolved_at` (acked_at
      // alone; the interim is `leave_null`, actions.ts), so a token id never reaches that column (actions.test.ts pins both). Should a
      // resolve ever set acked_by, pass userOf(actor) here, as the ack does.
      const outcome = await applyResolve(q, orgId, incident, actor.eventActorId, now, uuidv7);
      if (outcome.kind === 'changed') await this.releaseChildren(ctx, tenant, incident.id, incident.envId, now);
      return outcome;
    });
  }

  @Route(incidentsCreate)
  async create(@Ctx() ctx: RequestContext<typeof incidentsCreate>): Promise<unknown> {
    const tenant = tenantOf(ctx);
    const { orgId, query } = tenant;
    // The company row FIRST, FOR NO KEY UPDATE: the number is max + 1 under it, as the engine takes it (DECISIONS 2026-12-05), and every
    // check below reads after it. The archive of an environment takes the same row before it sets archived_at (a non-key update that the
    // KEY SHARE of readNewPlace does not stop): checked before this lock, an environment archived meanwhile would get a paging incident
    // nobody can ack or resolve (integration "an environment archived while the opening waits"). A refused caller waits for openings.
    if (!(await serialiseOpenings(query, orgId))) throw new ApiError('not_found', 'no such company');
    const envIds = await companyEnvIds(tenant);
    assertScopeAlive(ctx, envIds);
    const envId = ctx.body.env_id.toLowerCase();
    const serviceId = ctx.body.service_id === null ? null : ctx.body.service_id.toLowerCase();
    // The token and its creator SHARE (before any object, as every change: lock.ts), then the environment and the service KEY SHARE
    // (the insert names the environment).
    const access = await callerTokenAccess(ctx);
    const place = await readNewPlace(query, orgId, envId, serviceId);
    const actorId = assertMayCreate(ctx, place, envIds, access);
    const id = uuidv7();
    const opened = await openManual({
      query,
      orgId,
      id,
      now: ctx.now.getTime(),
      envId,
      serviceId,
      severity: ctx.body.severity,
      title: ctx.body.title,
      actorId,
      newId: uuidv7,
      params: INTERIM_MANUAL_OPEN_PARAMS,
    });
    // Keys and the name of the problem only (the engine's incident.policy_unusable), never a value of the policy.
    if (opened.policy.problem !== null) this.logger.warn('incident.policy_unusable', { orgId, incidentId: id, problem: opened.policy.problem });
    if (opened.problem !== null) this.logger.warn('incident.open_warnings', { orgId, incidentId: id, warnings: [opened.problem] });
    const row = await readIncident(query, orgId, id);
    if (row === null) throw new FoundationError('an inserted incident is there');
    // The title is the member's text: the audit keeps its length, not the text (as notes).
    await ctx.audit.record({ objectType: 'incident', objectId: id, envId, before: null, after: { ...incidentAudit(row), manual: true, policy_id: row['policy_id'] ?? null, title_length: ctx.body.title.length, messages: opened.messages } });
    const data = { incident_id: id, number: Number(row['number']), status: IncidentStatus.parse(row['status']), severity: Severity.parse(row['severity']) };
    this.realtime.publish(ctx, tenant, { type: 'incident.opened', org_id: orgId, env_id: envId, at: ctx.now.toISOString(), data });
    return incidentView(row);
  }

  @Route(incidentsEscalate)
  async escalate(@Ctx() ctx: RequestContext<typeof incidentsEscalate>): Promise<unknown> {
    const tenant = tenantOf(ctx);
    const { before, actor } = await this.lockedForChange(ctx, tenant, 'incidents.escalate', 'ESCALATE');
    const outcome: ManualOutcome = await manualEscalate({
      query: tenant.query,
      orgId: tenant.orgId,
      incidentId: String(before['id']),
      actorId: actor.eventActorId,
      now: ctx.now.getTime(),
      params: INTERIM_MANUAL_PARAMS,
      newId: uuidv7,
      // The level the person saw: another level by now answers 200 with the incident and nothing sent (unchanged: already_applied).
      ...(ctx.body?.expect_level === undefined ? {} : { expectLevel: ctx.body.expect_level }),
      warn: (event, fields) => this.logger.warn(event, fields),
    });
    switch (outcome.kind) {
      case 'escalated':
      case 'unchanged':
        return outcome.kind === 'escalated'
          ? this.answer(ctx, tenant, before, { index: outcome.index, restart: outcome.restart, messages: outcome.messages }, 'incident.escalated')
          : this.answer(ctx, tenant, before, { unchanged: outcome.reason }, null);
      case 'not_found':
        throw incidentNotFound();
      case 'refused':
        throw new ApiError('invalid_state', 'the incident cannot be escalated in its state');
      case 'invalid':
        return this.broken(outcome.field, tenant.orgId, String(before['id']));
    }
  }

  @Route(incidentsNote)
  async note(@Ctx() ctx: RequestContext<typeof incidentsNote>): Promise<unknown> {
    const tenant = tenantOf(ctx);
    const { before, actor } = await this.lockedForChange(ctx, tenant, 'incidents.note');
    const id = uuidv7();
    const rows = await tenant.query(
      `INSERT INTO incident_events (org_id, id, incident_id, type, actor_id, data) VALUES ($1, $2, $3, 'note', $4, $5::jsonb)
        RETURNING id, at, type, actor_id, data`,
      [tenant.orgId, id, String(before['id']), actor.eventActorId, JSON.stringify({ text: ctx.body.text })],
    );
    const row = rows[0];
    if (row === undefined) throw new FoundationError('an insert returns its row');
    // The text of a note is the member's: the audit keeps its length, not the text.
    await ctx.audit.record({ objectType: 'incident', objectId: String(before['id']), envId: String(before['env_id']), after: { note_id: id, length: ctx.body.text.length } });
    this.realtime.publish(ctx, tenant, { type: 'incident.event', org_id: tenant.orgId, env_id: String(before['env_id']), at: ctx.now.toISOString(), data: { incident_id: String(before['id']), event_id: id, event_type: 'note' } });
    return eventView(row);
  }

  /**
   * Snooze (T-268): mutes the repeats of this incident to the caller for N minutes (BUSINESS_LOGIC 4); the escalation goes on. The
   * person of a push action token (`dz_ack_`, the iOS SNOOZE action) acts like the signed-in member, as for ack; an API token acts for
   * its creator (Q-100 interim, as acked_by). A resolved incident is 409. Audited; nothing is published (nobody else sees a snooze).
   */
  @Route(incidentsSnooze)
  async snooze(@Ctx() ctx: RequestContext<typeof incidentsSnooze>): Promise<unknown> {
    const tenant = tenantOf(ctx);
    const { incident, before, actor } = await this.lockedForChange(ctx, tenant, 'incidents.ack', 'SNOOZE');
    if (incident.status === 'resolved') throw new ApiError('invalid_state', 'a resolved incident cannot be snoozed');
    const userId = userOf(actor);
    const { until } = await snoozeIncident(tenant.query, tenant.orgId, incident.id, userId, ctx.body.minutes);
    await ctx.audit.record({
      objectType: 'incident',
      objectId: incident.id,
      envId: incident.envId,
      after: { snoozed_by: userId, minutes: ctx.body.minutes, snoozed_until: until.toISOString() },
    });
    return incidentView(before);
  }

  /**
   * Publish an update on the status pages (T-268): the pages that show the root service of the incident (INCIDENT_PAGE_PARAMS), each
   * through publishStatusUpdate (its row and its subscriber mail in this transaction), and one `status_page` event, audited. The public
   * snapshot of this process drops the pages after COMMIT (others show it within their 30 s); clients refresh on `incident.event`.
   */
  @Route(incidentsStatusPage)
  async statusPage(@Ctx() ctx: RequestContext<typeof incidentsStatusPage>): Promise<unknown> {
    const tenant = tenantOf(ctx);
    // A blank text would be published and mailed to every subscriber (the contract bounds only the length).
    if (ctx.body.message.trim() === '') throw new ApiError('validation_failed', 'the message of a status page update must not be blank', { field: 'body.message' });
    const id = ctx.params.id.toLowerCase();
    assertOwnIncident(ctx, id);
    // The locks of every change (lock.ts): company, then the token and its creator, then the incident.
    const { envIds, access, locked } = await lockForChange(ctx, tenant, id);
    const place = await placeOf(tenant.query, tenant.orgId, locked.incident.envId, locked.incident.rootServiceId);
    if (!seeIncident(ctx, place, envIds).visible) throw incidentNotFound();
    const actorId = assertMayPublish(ctx, place, envIds, access);
    await assertPublishable(tenant.query, tenant.orgId, locked.incident.envId, INCIDENT_PAGE_PARAMS);
    const targets = await targetPages(tenant.query, tenant.orgId, locked.incident.rootServiceId, INCIDENT_PAGE_PARAMS);
    if (targets.pages.length === 0) throw new ApiError('invalid_state', 'no status page shows the service of this incident');
    if (targets.cut) this.logger.warn('incident.status_pages_cut', { orgId: tenant.orgId, incidentId: id, max: INCIDENT_PAGE_PARAMS.maxPages });
    const published = await publishIncidentUpdate(tenant, targets.pages, { incidentId: id, actorId, state: ctx.body.state, message: ctx.body.message }, uuidv7);
    const eventId = String(published.event['id']);
    // The message is the member's text: the audit keeps its length, not the text (as notes).
    await ctx.audit.record({
      objectType: 'incident',
      objectId: id,
      envId: locked.incident.envId,
      after: { status_event_id: eventId, state: ctx.body.state, length: ctx.body.message.length, page_ids: published.pages.map((p) => p.id), update_ids: published.updateIds },
    });
    const slugs = published.pages.map((p) => p.slug);
    ctx.afterCommit(() => evictSnapshots(slugs));
    this.realtime.publish(ctx, tenant, { type: 'incident.event', org_id: tenant.orgId, env_id: locked.incident.envId, at: ctx.now.toISOString(), data: { incident_id: id, event_id: eventId, event_type: 'status_page' } });
    return eventView(published.event);
  }

  @Route(incidentsPostmortemGet)
  async postmortemGet(@Ctx() ctx: RequestContext<typeof incidentsPostmortemGet>): Promise<unknown> {
    const tenant = tenantOf(ctx);
    const envIds = await companyEnvIds(tenant);
    listScope(ctx, envIds);
    const { row } = await this.seen(ctx, tenant, ctx.params.id.toLowerCase(), envIds);
    const found = await readPostmortem(tenant.query, tenant.orgId, String(row['id']));
    if (found === null) throw new ApiError('not_found', 'no postmortem yet');
    return postmortemView(found);
  }

  @Route(incidentsPostmortemPut)
  async postmortemPut(@Ctx() ctx: RequestContext<typeof incidentsPostmortemPut>): Promise<unknown> {
    const tenant = tenantOf(ctx);
    const { before } = await this.lockedForChange(ctx, tenant, 'postmortems.manage');
    const { orgId, query } = tenant;
    const incidentId = String(before['id']);
    // The incident row is locked: two saves of one postmortem are serialised, so read-then-insert never makes two.
    const stored = await readPostmortem(query, orgId, incidentId);
    const body = JSON.stringify(ctx.body.body);
    const tasks = JSON.stringify(ctx.body.tasks);
    const rows =
      stored === null
        ? await query(
            `INSERT INTO postmortems (org_id, id, incident_id, status, body, tasks) VALUES ($1, $2, $3, $4, $5::jsonb, $6::jsonb) RETURNING ${PM_COLUMNS}`,
            [orgId, uuidv7(), incidentId, ctx.body.status, body, tasks],
          )
        : await query(`UPDATE postmortems SET status = $3, body = $4::jsonb, tasks = $5::jsonb WHERE org_id = $1 AND id = $2 RETURNING ${PM_COLUMNS}`, [
            orgId,
            String(stored['id']),
            ctx.body.status,
            body,
            tasks,
          ]);
    const saved = rows[0];
    if (saved === undefined) throw new FoundationError('a postmortem write returns its row');
    const snapshot = postmortemAudit;
    await ctx.audit.record({ objectType: 'postmortem', objectId: String(saved['id']), envId: String(before['env_id']), before: stored === null ? null : snapshot(stored), after: snapshot(saved) });
    return postmortemView(saved);
  }

  /**
   * AI draft of the postmortem (T-235, draft.ts): a suggestion from this incident's own data, never stored. The rights of a save
   * (`postmortems.manage`, the same locks), then the company switch and its region (409 `ai_unavailable`), the per-incident rate
   * limit (429), the audit entry; the model is asked outside the transaction (app/probe-steps.ts, DRAFT_CAPS). A failure of the model is
   * 503 and is logged by its kind only, never with the prompt or the answer.
   */
  @Route(incidentsPostmortemDraft)
  async postmortemDraft(@Ctx() ctx: RequestContext<typeof incidentsPostmortemDraft>): Promise<unknown> {
    const tenant = tenantOf(ctx);
    const { before } = await this.lockedForChange(ctx, tenant, 'postmortems.manage');
    const { orgId, query } = tenant;
    const incidentId = String(before['id']);
    const envId = String(before['env_id']);
    const ai = await aiState(query, orgId, this.ai);
    if (ai.provider === null) throw aiUnavailable(ai.availability);
    const provider = ai.provider;
    // Busy slots refuse before the stamp: a refused request does not use up the minute of the incident.
    this.slots.check(DRAFT_CAPS, orgId, callerOf(ctx.principal));
    if (!(await stampDraft(query, orgId, incidentId, INTERIM_AI_PARAMS.minIntervalMs))) throw draftTooSoon(INTERIM_AI_PARAMS.minIntervalMs);
    const input = await draftInput(query, orgId, incidentId, ctx.now.getTime());
    if (input === null) throw new FoundationError('a locked incident is still there');
    const stored = await readPostmortem(query, orgId, incidentId);
    const answerId = stored === null ? uuidv7() : String(stored['id']);
    await ctx.audit.record({ objectType: 'incident', objectId: incidentId, envId, after: { ai_postmortem_draft: 'asked', provider: provider.name } });
    return detached({
      caps: DRAFT_CAPS,
      probe: (signal) => runDraft(provider, input, signal),
      settle: {
        kind: 'transaction',
        run: async (end, step) => {
          const outcome = end.kind === 'timed_out' ? ({ kind: 'failed', reason: 'timeout' } as const) : end.value;
          if (outcome.kind === 'failed') {
            this.logger.warn('ai.draft_failed', { orgId, incidentId, provider: provider.name, reason: outcome.reason });
            throw new ApiError('unavailable', 'the AI could not build a draft now, try again later');
          }
          await step.audit.record({ objectType: 'incident', objectId: incidentId, envId, after: draftAudit(outcome.draft) });
          return draftView(answerId, incidentId, outcome.draft, step.now);
        },
      },
    });
  }

  // ---- helpers ------------------------------------------------------------------------------------------------------------

  /** Releases the incidents absorbed into a root this request resolved; each one is audited and published after COMMIT. */
  private async releaseChildren(ctx: RequestContext<typeof incidentsResolve>, tenant: Tenant, rootId: string, rootEnvId: string, now: number): Promise<void> {
    const released = await releaseAbsorbed(tenant.query, tenant.orgId, rootId, rootEnvId, now, uuidv7, (event, fields) => this.logger.warn(event, fields));
    for (const child of released) {
      const row = await readIncident(tenant.query, tenant.orgId, child.incidentId);
      if (row === null) throw new FoundationError('a locked incident is still there');
      await ctx.audit.record({ objectType: 'incident', objectId: child.incidentId, envId: child.envId, before: { grouped_into: rootId }, after: { ...incidentAudit(row), grouped_into: null, released_by: rootId, messages: child.messages } });
      const data = { incident_id: child.incidentId, number: Number(row['number']), status: IncidentStatus.parse(row['status']), severity: Severity.parse(row['severity']) };
      this.realtime.publish(ctx, tenant, { type: 'incident.updated', org_id: tenant.orgId, env_id: child.envId, at: ctx.now.toISOString(), data });
    }
  }

  /** A stored incident the caller sees, else a 404 (as if it did not exist); `shown`: objectView().envIds (sightOf). */
  private async seen(ctx: RequestContext, tenant: Tenant, id: string, envIds: readonly string[]): Promise<{ row: Row; shown: readonly string[] }> {
    assertOwnIncident(ctx, id);
    const row = await readIncident(tenant.query, tenant.orgId, id);
    if (row === null) throw incidentNotFound();
    const place = await placeOf(tenant.query, tenant.orgId, String(row['env_id']), typeof row['root_service_id'] === 'string' ? row['root_service_id'] : null);
    // The person paged about it sees it whole, also outside their environments (T-471).
    const view = await sightOf(ctx, tenant.query, tenant.orgId, String(row['id']), place, envIds, ALERTED_ACCESS_PARAMS);
    if (!view.visible) throw incidentNotFound();
    return { row, shown: view.envIds };
  }

  /** lock.ts: the locks, seeing (404) and changing (canChange) of the stored incident of the path. */
  private lockedForChange(
    ctx: RequestContext<
      typeof incidentsAck | typeof incidentsResolve | typeof incidentsEscalate | typeof incidentsNote | typeof incidentsPostmortemPut | typeof incidentsPostmortemDraft | typeof incidentsSnooze
    >,
    tenant: Tenant,
    action: IncidentAction,
    pushAction: PushAction | null = null,
  ): Promise<Locked> {
    return lockedForChange(ctx, tenant, ctx.params.id.toLowerCase(), action, pushAction);
  }

  private async transition(
    ctx: RequestContext<typeof incidentsAck | typeof incidentsResolve>,
    action: 'incidents.ack' | 'incidents.resolve',
    decide: (q: Query, orgId: string, incident: Incident, actor: Actor, now: number) => Promise<ActionOutcome>,
  ): Promise<unknown> {
    const tenant = tenantOf(ctx);
    const { incident, before, actor } = await this.lockedForChange(ctx, tenant, action, action === 'incidents.ack' ? 'ACK' : null);
    const outcome = await decide(tenant.query, tenant.orgId, incident, actor, ctx.now.getTime());
    switch (outcome.kind) {
      case 'changed':
      case 'unchanged':
        return outcome.kind === 'unchanged'
          ? this.answer(ctx, tenant, before, { unchanged: 'already_applied' }, null)
          : this.answer(ctx, tenant, before, {}, action === 'incidents.ack' ? 'incident.acked' : 'incident.resolved');
      case 'refused':
        throw new ApiError('invalid_state', action === 'incidents.ack' ? 'a resolved incident cannot be acknowledged' : 'the incident cannot be resolved in its state');
      case 'invalid':
        return this.broken(outcome.field, tenant.orgId, String(before['id']));
    }
  }

  /** The incident after the change, audited (a repeat is audited too: the pipeline demands an entry, its diff is empty). */
  private async answer(ctx: RequestContext, tenant: Tenant, before: Row, extra: Readonly<Record<string, unknown>>, published: 'incident.acked' | 'incident.resolved' | 'incident.escalated' | null): Promise<unknown> {
    const after = await readIncident(tenant.query, tenant.orgId, String(before['id']));
    if (after === null) throw new FoundationError('a locked incident is still there');
    await ctx.audit.record({ objectType: 'incident', objectId: String(before['id']), envId: String(before['env_id']), before: incidentAudit(before), after: { ...incidentAudit(after), ...extra } });
    // Clients refresh on the event (sent after COMMIT by the ws module); a repeat that changed nothing publishes nothing.
    if (published !== null) {
      const data = { incident_id: String(after['id']), number: Number(after['number']), status: IncidentStatus.parse(after['status']), severity: Severity.parse(after['severity']) };
      this.realtime.publish(ctx, tenant, { type: published, org_id: tenant.orgId, env_id: String(after['env_id']), at: ctx.now.toISOString(), data } as const);
    }
    return incidentView(after);
  }

  /** A stored row or policy copy core cannot use: a server fault, logged without values, and the request rolls back. */
  private broken(field: string, orgId: string, incidentId: string): never {
    // Keys only (the worker logs orgId, incidentId and the field): never a value of the row or of the policy copy.
    const error = new FoundationError(`incident input is invalid: field=${field} orgId=${orgId} incidentId=${incidentId}`);
    this.logger.error('incident.invalid', error);
    throw error;
  }
}

const PM_COLUMNS = 'id, incident_id, status, body, tasks, updated_at';

async function readPostmortem(query: Query, orgId: string, incidentId: string): Promise<Row | null> {
  const rows = await query(`SELECT ${PM_COLUMNS} FROM postmortems WHERE org_id = $1 AND incident_id = $2`, [orgId, incidentId]);
  return rows[0] ?? null;
}

/** The audit of a postmortem keeps its status and the sizes of its texts, never the texts (as notes keep only their length). */
export function postmortemAudit(row: Row): Record<string, unknown> {
  const body = row['body'];
  const sections: Record<string, number> = {};
  if (typeof body === 'object' && body !== null && !Array.isArray(body)) {
    for (const [key, value] of Object.entries(body)) if (typeof value === 'string') sections[key] = value.length;
  }
  const tasks = row['tasks'];
  return { status: row['status'], section_lengths: sections, tasks: Array.isArray(tasks) ? tasks.length : 0 };
}

function postmortemView(row: Row): Record<string, unknown> {
  return { id: row['id'], incident_id: row['incident_id'], status: row['status'], body: row['body'], tasks: row['tasks'], updated_at: iso(row['updated_at']) };
}

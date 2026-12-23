// The routes matrix (N?/G3), message templates (N5) and personal notification rules (X1). Routes and templates are company-wide
// (`view`, `integrations.manage` admin, Q-54 provisional). Personal rules are those of the member of the request (`/me/...`, `view`
// with minRole viewer, contracts me): each member reads and writes only their own rows.
import { Controller, Inject } from '@nestjs/common';
import { meNotificationRulesGet, meNotificationRulesPut } from '@dozor/contracts/me';
import { routesGet, routesPut } from '@dozor/contracts/routes';
import { templatesGet, templatesPut } from '@dozor/contracts/templates';
import { ApiError, Ctx, type RequestContext, Route } from '../../app/index.ts';
import { memberOf, tenantOf } from './access.ts';
import { recoveryInForce, requestedRoutes, routesAnswer, routesDiff, templateToStore, userRulesAnswer, userRulesToStore } from './documents.ts';
import type { AlertingStore } from './store.ts';
import { callerLocale, templateAnswer } from './templates.ts';
import { ALERTING_STORE } from './tokens.ts';

@Controller()
export class DocumentsController {
  constructor(@Inject(ALERTING_STORE) private readonly store: AlertingStore) {}

  @Route(routesGet)
  async getRoutes(@Ctx() ctx: RequestContext<typeof routesGet>): Promise<unknown> {
    return routesAnswer(await this.store.listRoutes(tenantOf(ctx)));
  }

  /** Replaces the whole matrix: rows of channels of the company only; only the difference is written. */
  @Route(routesPut)
  async putRoutes(@Ctx() ctx: RequestContext<typeof routesPut>): Promise<unknown> {
    const t = tenantOf(ctx);
    const wanted = requestedRoutes(ctx.body.routes);
    await this.store.lockCompany(t);
    const known = await this.store.channelIdsAmong(
      t,
      wanted.map((r) => r.channelId),
    );
    const unknown = wanted.findIndex((r) => !known.has(r.channelId));
    if (unknown !== -1) throw new ApiError('validation_failed', 'no such channel', { field: `body.routes.${String(unknown)}.channel_id` });
    const stored = await this.store.listRoutes(t);
    const { removed, added } = routesDiff(stored, wanted);
    await this.store.deleteRoutes(t, removed);
    await this.store.insertRoutes(t, added);
    const before = routesAnswer(stored);
    const after = routesAnswer(wanted);
    await ctx.audit.record({ objectType: 'routes', objectId: null, before, after });
    return after;
  }

  @Route(templatesGet)
  async getTemplate(@Ctx() ctx: RequestContext<typeof templatesGet>): Promise<unknown> {
    const t = tenantOf(ctx);
    const { event, channel } = ctx.params;
    const stored = await this.store.findTemplate(t, event, channel);
    // No template: the worker sends its built-in text, and the editor starts from the same words (core defaultTemplate) in the
    // caller's language; `updated_at` null says "never saved" (T-334). The locale is read only when it is needed; a caller who is not a
    // person of the company (none reaches this USER route today) gets Russian, the default language, rather than a new refusal.
    const locale = stored !== null || ctx.member === null ? 'ru' : await callerLocale(t, ctx.member.userId);
    return templateAnswer(event, channel, stored, locale);
  }

  /** Saved as normaliseTemplate gives it (CRLF and CR become LF) and only when core can render it (validateTemplate). */
  @Route(templatesPut)
  async putTemplate(@Ctx() ctx: RequestContext<typeof templatesPut>): Promise<unknown> {
    const t = tenantOf(ctx);
    const { event, channel } = ctx.params;
    const body = templateToStore(channel, ctx.body.body);
    await this.store.lockCompany(t);
    const before = await this.store.findTemplate(t, event, channel);
    const saved = await this.store.upsertTemplate(t, event, channel, body);
    const key = `${event}/${channel}`;
    await ctx.audit.record({ objectType: 'message_template', objectId: null, before: before === null ? null : { key, body: before.body }, after: { key, body: saved.body } });
    return { event, channel, body: saved.body, updated_at: saved.updatedAt.toISOString() };
  }

  /** The rules and the M5 Recovery switch in force (T-416: the stored choice, or the interim default for a member who never chose). */
  @Route(meNotificationRulesGet)
  async getPersonal(@Ctx() ctx: RequestContext<typeof meNotificationRulesGet>): Promise<unknown> {
    const t = tenantOf(ctx);
    const member = memberOf(ctx);
    const rules = userRulesAnswer(await this.store.listUserRules(t, member.userId));
    return { ...rules, recovery: recoveryInForce(await this.store.readRecovery(t, member.userId)) };
  }

  /**
   * Replaces the rules of the member of the request, checked with core and the limits of Q-52 (documents.ts PERSONAL_LIMITS). `recovery`
   * is stored only when the body carries it: a client of before T-392 never touches the switch. The audit carries the stored switch
   * before and after (null: never chose), next to the rules.
   */
  @Route(meNotificationRulesPut)
  async putPersonal(@Ctx() ctx: RequestContext<typeof meNotificationRulesPut>): Promise<unknown> {
    const t = tenantOf(ctx);
    const member = memberOf(ctx);
    const rules = userRulesToStore(ctx.body.rules);
    const wanted = ctx.body.recovery;
    // One writer of the rules of a company at a time (store.ts): a repeated PUT of the same person cannot meet a half-replaced set.
    await this.store.lockCompany(t);
    // The rows written below reference the membership: it is locked FOR KEY SHARE before any of them. A removal that committed after the
    // check of the request (a leave, a removal by an admin) is seen here and refused like any non-member, never a foreign-key conflict.
    if (!(await this.store.lockMembership(t, member.userId))) throw new ApiError('forbidden', 'not allowed');
    const before = { ...userRulesAnswer(await this.store.listUserRules(t, member.userId)), recovery: await this.store.readRecovery(t, member.userId) };
    await this.store.replaceUserRules(t, member.userId, rules);
    const recovery = wanted === undefined ? before.recovery : await this.store.writeRecovery(t, member.userId, wanted);
    const after = { ...userRulesAnswer(await this.store.listUserRules(t, member.userId)), recovery };
    await ctx.audit.record({ objectType: 'user_rules', objectId: member.userId, before, after });
    return { ...after, recovery: recoveryInForce(recovery) };
  }
}

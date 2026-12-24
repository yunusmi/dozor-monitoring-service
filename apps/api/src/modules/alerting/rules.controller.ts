// Alert rules (G2) and the daily digest (G3), registered in module.ts with the SQL store (settings-store.ts, tables of T-310); the HTTP
// tests run them against an in-memory store, rules.integration.ts against the database. The incident engine reads the same documents
// (apps/worker/src/incidents/alert-rules.ts).
//
// Alert rules: viewing is `rules.view` (defaults and overrides of visible live environments). A change is `rules.manage`
// (engineer, reach `environments`, T-144): the handler asks core canChange for every part the PUT changes, over the union of the
// environments before and after (core takes both sides): the defaults are a rule of EVERY environment (`envIds: null`, "all"), an
// override is a rule of its one environment (added: `before: 'new'`, removed: `after: 'deleted'`). An unchanged part needs nothing.
// Digest: `view`, change `org.settings` (admin, Q-54 provisional).
import { Controller, Inject } from '@nestjs/common';
import { alertRulesGet, alertRulesPut } from '@dozor/contracts/alerting';
import { digestGet, digestPut } from '@dozor/contracts/digest';
import { canChange, type ChangedObject, visibleEnvironmentIds } from '@dozor/core/config';
import { DIGEST_SECTIONS, normalizeDigestSections, validateDigestSettings } from '@dozor/core/notify';
import { ApiError, Ctx, type RequestContext, Route, viewScope } from '../../app/index.ts';
import { memberOf, tenantOf } from './access.ts';
import { canonical, checkRules, normaliseRules, type RulesDocument, rulesAnswer, rulesChange, storedRules } from './rules.ts';
import type { SettingsStore, StoredDigest } from './settings-store.ts';
import type { AlertingStore } from './store.ts';
import { ALERTING_STORE, SETTINGS_STORE } from './tokens.ts';

function visibleRules(doc: RulesDocument, visible: readonly string[]): RulesDocument {
  const ids = new Set(visible);
  if (ids.size === 0) throw new ApiError('env_scope_denied', 'no visible environment');
  return { defaults: doc.defaults, overrides: doc.overrides.filter((o) => ids.has(o.env_id)) };
}

const rule = (envIds: readonly string[] | null): ChangedObject => ({ kind: 'rule', envIds });

/** INTERIM: the digest of a company that never saved one (off, 09:00 in the zone of the company, every section of core). */
export const DIGEST_DEFAULT_TIME = '09:00';

@Controller()
export class RulesController {
  constructor(
    @Inject(SETTINGS_STORE) private readonly settings: SettingsStore,
    @Inject(ALERTING_STORE) private readonly store: AlertingStore,
  ) {}

  @Route(alertRulesGet)
  async getRules(@Ctx() ctx: RequestContext<typeof alertRulesGet>): Promise<unknown> {
    const t = tenantOf(ctx);
    const read = await this.settings.readRules(t);
    const member = memberOf(ctx);
    const doc = storedRules(read.defaults, read.overrides);
    if (member.envScope === null) return rulesAnswer(doc);
    const live = (await this.settings.environments(t)).filter((e) => !e.archived).map((e) => e.id);
    const visible = viewScope(member, 'rules.view', live);
    return rulesAnswer(visible === null ? doc : visibleRules(doc, visible));
  }

  @Route(alertRulesPut)
  async putRules(@Ctx() ctx: RequestContext<typeof alertRulesPut>): Promise<unknown> {
    const t = tenantOf(ctx);
    const member = memberOf(ctx);
    const next = normaliseRules(JSON.parse(JSON.stringify(ctx.body)) as RulesDocument);
    await this.store.lockCompany(t);
    const read = await this.settings.readRules(t);
    const complete = storedRules(read.defaults, read.overrides);
    const envs = await this.settings.environments(t);
    const live = envs.filter((e) => !e.archived).map((e) => e.id);
    // A limited PUT replaces only what GET returned. Hidden rows never participate in a diff or a validation error.
    const before = member.envScope === null ? complete : visibleRules(complete, visibleEnvironmentIds(member, live));
    const change = rulesChange(before, next);
    // Rights first: a limited member learns nothing of the validity of a part they may not change.
    const allowed =
      (!change.defaultsChanged || canChange(member, 'rules.manage', { before: rule(null), after: rule(null) }, live)) &&
      change.envs.every((e) => canChange(member, 'rules.manage', { before: e.before ? rule([e.envId]) : 'new', after: e.after ? rule([e.envId]) : 'deleted' }, live));
    if (!allowed) {
      if (member.envScope !== null) throw new ApiError('env_scope_denied', 'not allowed with access limited to some environments');
      const index = next.overrides.findIndex((o) => !live.includes(o.env_id) && change.envs.some((e) => e.envId === o.env_id));
      throw new ApiError('validation_failed', 'no such environment', { field: index === -1 ? 'body.overrides' : `body.overrides.${String(index)}.env_id` });
    }
    checkRules(next, before, new Set(live));
    const upserts = next.overrides.filter((o) => change.envs.some((e) => e.envId === o.env_id && e.after)).map((o) => ({ envId: o.env_id, rules: o.rules }));
    const deletes = change.envs.filter((e) => !e.after).map((e) => e.envId);
    if (change.defaultsChanged || read.defaults === null || upserts.length > 0 || deletes.length > 0) await this.settings.writeRules(t, next.defaults, upserts, deletes);
    const answer = rulesAnswer(next);
    // The audit still records the entire document, including the untouched overrides.
    const hidden = complete.overrides.filter((o) => !before.overrides.includes(o));
    const after = rulesAnswer({ defaults: next.defaults, overrides: [...next.overrides, ...hidden] });
    await ctx.audit.record({ objectType: 'alert_rules', objectId: null, before: rulesAnswer(complete) as unknown as Record<string, unknown>, after: after as unknown as Record<string, unknown> });
    return answer;
  }

  @Route(digestGet)
  async getDigest(@Ctx() ctx: RequestContext<typeof digestGet>): Promise<unknown> {
    const t = tenantOf(ctx);
    return digestAnswer((await this.settings.readDigest(t)) ?? (await this.#defaultDigest(ctx)));
  }

  @Route(digestPut)
  async putDigest(@Ctx() ctx: RequestContext<typeof digestPut>): Promise<unknown> {
    const t = tenantOf(ctx);
    const body = ctx.body;
    const [problem] = validateDigestSettings(body.time, body.timezone);
    if (problem !== undefined) throw new ApiError('validation_failed', 'the time or the time zone cannot be used', { field: problem === 'digest.invalid_time' ? 'body.time' : 'body.timezone' });
    const { sections, unknown } = normalizeDigestSections(body.sections);
    if (unknown.length > 0) {
      const index = body.sections.findIndex((s) => unknown.includes(s));
      throw new ApiError('validation_failed', `a section is one of ${DIGEST_SECTIONS.join(', ')}`, { field: `body.sections.${String(index)}` });
    }
    await this.store.lockCompany(t);
    const stored = await this.settings.readDigest(t);
    const before = stored ?? (await this.#defaultDigest(ctx));
    // Switched on now: the slots before this moment are not sent (core digestDue).
    const enabledAt = body.enabled ? (stored?.enabled === true ? stored.enabledAt : ctx.now) : null;
    const next: StoredDigest = { enabled: body.enabled, time: body.time, timezone: body.timezone, sections, enabledAt };
    if (stored === null || canonical(digestAnswer(stored)) !== canonical(digestAnswer(next))) await this.settings.writeDigest(t, next);
    const answer = digestAnswer(next);
    await ctx.audit.record({ objectType: 'digest', objectId: null, before: digestAnswer(before), after: answer });
    return answer;
  }

  async #defaultDigest(ctx: RequestContext): Promise<StoredDigest> {
    return { enabled: false, time: DIGEST_DEFAULT_TIME, timezone: await this.settings.companyTimeZone(tenantOf(ctx)), sections: [...DIGEST_SECTIONS], enabledAt: null };
  }
}

export const digestAnswer = (d: StoredDigest): Record<string, unknown> => ({ enabled: d.enabled, time: d.time, timezone: d.timezone, sections: [...d.sections] });

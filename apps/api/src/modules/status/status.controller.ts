// The status page editor (P1): list, create, change, the live preview, and the proof of the custom domain. Who: viewing is
// `status_page.view` (shown to members limited to some environments), changes `status_page.manage` (engineer; the custom domain is an
// admin field of the descriptor), the domain check `status_page.domain` (admin). Every change is audited in the request transaction.
import { Controller, Inject } from '@nestjs/common';
import { DbError } from '@dozor/database/client';
import { statusPagesVerifyDomain } from '@dozor/contracts/status-pages';
import type { z } from 'zod';
import { ApiError, Ctx, decodeCursor, FoundationError, type RequestContext, Route, toPage, tokenViewScope, viewScope } from '../../app/index.ts';
import { afterLook, cooldownLeft, VERIFY_POLICY } from '../domains/policy.ts';
import { type StoredDomain } from '../domains/store.ts';
import { DOMAIN_VERIFIER, type DomainVerifier } from '../domains/verifier.ts';
import { PROBE_GATE, type ProbeGate } from '../domains/gate.ts';
import { domainAudit } from '../domains/view.ts';
import { companyEnvIds } from '../services/store.ts';
import { PUBLIC_FEED, type PublicFeed } from '../public/feed.ts';
import { evictSnapshots } from '../public/pages.ts';
import { type StatusPageAnswer, statusPagesCreateAnswer, statusPagesListAnswer, statusPagesPreview, statusPagesUpdateAnswer } from './descriptors.ts';
import { challengeOf, coveredByConfirmed, domainsByName, ensureDomainRow, readCustomDomain } from './domain.ts';
import {
  assertServicesExist,
  type ComponentWrite,
  insertPage,
  type PageWrite,
  updatePage,
  listPages,
  loadPage,
  pageAudit,
  pageNotFound,
  reloadPage,
  shareCompany,
  type StoredPage,
  type Tenant,
  tenantOf,
  writeComponents,
} from './store.ts';

type PageAnswer = z.input<typeof StatusPageAnswer>;

export function pageView(page: StoredPage, domains: ReadonlyMap<string, StoredDomain>): PageAnswer {
  const row = page.customDomain === null ? undefined : domains.get(page.customDomain);
  return {
    id: page.id,
    name: page.name,
    slug: page.slug,
    custom_domain: page.customDomain,
    domain_verified_at: page.domainVerifiedAt?.toISOString() ?? null,
    options: { ...page.options },
    components: page.components.map((component) => ({ id: component.id, name: component.name, position: component.position, service_ids: [...component.serviceIds] })),
    domain_challenge: row === undefined ? null : challengeOf(row),
  };
}

/** The viewing check the pipeline demands of a `shown` route; status pages are company objects, so nothing is filtered. */
async function askViewScope(ctx: RequestContext, tenant: Tenant): Promise<void> {
  if (ctx.action === null) throw new FoundationError('a viewing route names its action');
  const envIds = await companyEnvIds(tenant);
  if (ctx.member !== null) viewScope(ctx.member, ctx.action, envIds);
  else if (ctx.principal.kind === 'token') tokenViewScope(ctx.principal, ctx.action, envIds);
  else throw new ApiError('forbidden', 'not a member of the company');
}

/** A unique index of the page: the slug (across companies) or a domain another company confirmed. */
function uniqueRefusal(error: unknown): ApiError | null {
  if (!(error instanceof DbError) || error.code !== 'unique_violation') return null;
  if (error.constraint === 'status_pages_slug_key') return new ApiError('slug_taken', 'this address is taken, choose another one', { field: 'body.slug' });
  if (error.constraint === 'status_pages_custom_domain_key') return new ApiError('conflict', 'another company confirmed this domain', { field: 'body.custom_domain' });
  return null;
}

async function guarded<T>(tenant: Tenant, write: () => Promise<T>): Promise<T> {
  try {
    return await tenant.savepoint(write);
  } catch (error) {
    throw uniqueRefusal(error) ?? error;
  }
}

function readOptions(options: unknown): Record<string, unknown> {
  if (typeof options !== 'object' || options === null || Array.isArray(options)) {
    throw new ApiError('validation_failed', 'options must be an object', { field: 'body.options' });
  }
  return { ...(options as Record<string, unknown>) };
}

const componentsOf = (input: readonly { name: string; service_ids: readonly string[] }[]): ComponentWrite[] =>
  input.map((component) => ({ name: component.name, serviceIds: [...new Set(component.service_ids)] }));

@Controller()
export class StatusPagesController {
  constructor(
    @Inject(DOMAIN_VERIFIER) private readonly verifier: DomainVerifier,
    @Inject(PROBE_GATE) private readonly gate: ProbeGate,
    @Inject(PUBLIC_FEED) private readonly feed: PublicFeed,
  ) {}

  @Route(statusPagesListAnswer)
  async list(@Ctx() ctx: RequestContext<typeof statusPagesListAnswer>): Promise<unknown> {
    const tenant = tenantOf(ctx);
    await askViewScope(ctx, tenant);
    const limit = ctx.query.limit;
    const rows = await listPages(tenant, decodeCursor(ctx.query.cursor), limit);
    const domains = await domainsByName(tenant);
    return toPage(rows, limit, (row) => ({ at: row.createdAt, id: row.id }), (row) => pageView(row, domains));
  }

  @Route(statusPagesCreateAnswer)
  async create(@Ctx() ctx: RequestContext<typeof statusPagesCreateAnswer>): Promise<unknown> {
    const tenant = tenantOf(ctx);
    const customDomain = readCustomDomain(ctx.body.custom_domain ?? null);
    const options = readOptions(ctx.body.options ?? {});
    const components = componentsOf(ctx.body.components);
    await shareCompany(tenant);
    await assertServicesExist(tenant, components);
    const domain = customDomain === null ? null : await this.claimDomain(ctx, tenant, customDomain);
    const verifiedAt = domain !== null && coveredByConfirmed(await domainsByName(tenant), domain) ? ctx.now : null;
    const id = await guarded(tenant, () => insertPage(tenant, { name: ctx.body.name, slug: ctx.body.slug, customDomain: domain, domainVerifiedAt: verifiedAt, options }));
    await writeComponents(tenant, id, [], components);
    const created = await reloadPage(tenant, id);
    await ctx.audit.record({ objectType: 'status_page', objectId: created.id, after: pageAudit(created) });
    return pageView(created, await domainsByName(tenant));
  }

  @Route(statusPagesUpdateAnswer)
  async update(@Ctx() ctx: RequestContext<typeof statusPagesUpdateAnswer>): Promise<unknown> {
    const tenant = tenantOf(ctx);
    const body = ctx.body;
    const customDomain = body.custom_domain === undefined ? undefined : readCustomDomain(body.custom_domain);
    const options = body.options === undefined ? undefined : readOptions(body.options);
    const components = body.components === undefined ? undefined : componentsOf(body.components);
    await shareCompany(tenant);
    const before = await loadPage(tenant, ctx.params.id, 'change');
    if (before === null) throw pageNotFound();
    if (components !== undefined) await assertServicesExist(tenant, components);
    const patch: { -readonly [K in keyof PageWrite]?: PageWrite[K] } = {};
    if (body.name !== undefined) patch.name = body.name;
    if (body.slug !== undefined) patch.slug = body.slug;
    if (options !== undefined) patch.options = options;
    if (customDomain !== undefined && customDomain !== before.customDomain) {
      patch.customDomain = customDomain;
      // A new name is unconfirmed (the trigger status_pages_domain resets it) unless a confirmed domain of the company covers it.
      const claimed = customDomain === null ? null : await this.claimDomain(ctx, tenant, customDomain);
      patch.domainVerifiedAt = claimed !== null && coveredByConfirmed(await domainsByName(tenant), claimed) ? ctx.now : null;
    }
    await guarded(tenant, () => updatePage(tenant, before.id, patch));
    if (components !== undefined) await writeComponents(tenant, before.id, before.components, components);
    const after = await reloadPage(tenant, before.id);
    await ctx.audit.record({ objectType: 'status_page', objectId: after.id, before: pageAudit(before), after: pageAudit(after) });
    // The public snapshot of this process shows the change at once (other processes within their 30 s).
    ctx.afterCommit(() => evictSnapshots([before.slug, after.slug]));
    return pageView(after, await domainsByName(tenant));
  }

  @Route(statusPagesVerifyDomain)
  async verifyDomain(@Ctx() ctx: RequestContext<typeof statusPagesVerifyDomain>): Promise<unknown> {
    const tenant = tenantOf(ctx);
    // The gate first, before any lock: a look-up holds the connection and the row for up to the probe time-out (domains/gate.ts).
    return this.gate.run(tenant.orgId, ctx.now, async (slot) => {
      const { models, transaction } = tenant;
      await shareCompany(tenant);
      const before = await loadPage(tenant, ctx.params.id, 'change');
      if (before === null) throw pageNotFound();
      const domain = before.customDomain;
      if (domain === null) throw new ApiError('invalid_state', 'the page has no custom domain');
      // A page saved before its domain row existed (or whose row was deleted in the domains screen) gets one now.
      const { row, created } = await ensureDomainRow(tenant, domain);
      if (created) await ctx.audit.record({ objectType: 'domain', objectId: row.id, after: domainAudit(row) });
      let verified: boolean;
      let outcome: string;
      if (coveredByConfirmed(await domainsByName(tenant), domain)) {
        verified = true;
        outcome = 'covered';
      } else {
        const wait = cooldownLeft(row, ctx.now, VERIFY_POLICY);
        if (wait > 0) throw new ApiError('rate_limited', `the domain was looked at a moment ago, try again in ${String(wait)} seconds`, { headers: { 'retry-after': String(wait) } });
        slot.claim(row.domain);
        const look = await this.verifier.verify({ domain: row.domain, method: 'dns', challenge: row.challenge });
        const next = afterLook(row, look, ctx.now, VERIFY_POLICY);
        await models.DomainVerification.update({ verifiedAt: next.verifiedAt, lastCheckedAt: next.lastCheckedAt }, { where: { id: row.id }, transaction });
        const changed = (await domainsByName(tenant)).get(domain);
        if (changed === undefined) throw new FoundationError('a domain written in this transaction is missing');
        await ctx.audit.record({ objectType: 'domain', objectId: row.id, before: domainAudit(row), after: { ...domainAudit(changed), outcome: look } });
        verified = changed.verifiedAt !== null;
        outcome = look;
      }
      // `unreachable` keeps what the page had; a proof found or gone moves the page with its domain row.
      const pageVerifiedAt = outcome === 'unreachable' ? before.domainVerifiedAt : verified ? (before.domainVerifiedAt ?? ctx.now) : null;
      if (pageVerifiedAt !== before.domainVerifiedAt) {
        await guarded(tenant, () => updatePage(tenant, before.id, { domainVerifiedAt: pageVerifiedAt }));
      }
      const after = await reloadPage(tenant, before.id);
      await ctx.audit.record({ objectType: 'status_page', objectId: after.id, before: pageAudit(before), after: { ...pageAudit(after), outcome } });
      return { verified: after.domainVerifiedAt !== null, domain_verified_at: after.domainVerifiedAt?.toISOString() ?? null, challenge: challengeOf(row) };
    });
  }

  @Route(statusPagesPreview)
  async preview(@Ctx() ctx: RequestContext<typeof statusPagesPreview>): Promise<unknown> {
    const tenant = tenantOf(ctx);
    await askViewScope(ctx, tenant);
    const page = await loadPage(tenant, ctx.params.id, 'none');
    if (page === null) throw pageNotFound();
    return this.feed.preview(tenant, page, ctx.now);
  }

  /** The row of domain_verifications for the page's domain exists afterwards (created and audited when new); returns the name. */
  private async claimDomain(ctx: RequestContext, tenant: Tenant, domain: string): Promise<string> {
    const { row, created } = await ensureDomainRow(tenant, domain);
    if (created) await ctx.audit.record({ objectType: 'domain', objectId: row.id, after: domainAudit(row) });
    return row.domain;
  }
}

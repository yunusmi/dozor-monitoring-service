// The status page editor (P1): list, create, change, the live preview, and the proof of the custom domain. Who: viewing is
// `status_page.view` (shown to members limited to some environments), changes `status_page.manage` (engineer; the custom domain is an
// admin field of the descriptor), the domain check `status_page.domain` (admin). Every change is audited in the request transaction
// (the outcome of a domain look-up in the short transaction that writes it).
import { Controller, Inject, Optional } from '@nestjs/common';
import { RateLimiter } from '../../app/rate-limit.ts';
import { DbError } from '@dozor/database/client';
import {
  StatusPageServerOptions,
  type StatusPageView,
  statusPagesAvailability,
  statusPagesCreate,
  statusPagesList,
  statusPagesPreview,
  statusPagesUpdate,
  statusPagesVerifyDomain,
} from '@dozor/contracts/status-pages';
import type { z } from 'zod';
import {
  ApiError,
  type ApiDatabase,
  DATABASE,
  type AuditRecorder,
  callerOf,
  Ctx,
  decodeCursor,
  detached,
  FoundationError,
  PROBE_SLOTS,
  type ProbeCaps,
  type ProbeEnd,
  type ProbeSlots,
  type RequestContext,
  Route,
  type SettleStep,
  toPage,
  tokenViewScope,
  viewScope,
} from '../../app/index.ts';
import { COUNT_SCAN, COUNT_SCAN_LIMIT } from '../checks/unverified.ts';
import { type Claim, confirmedOf, lockCoveredClaims, releaseClaims, uncoveredClaims } from '../domains/claims.ts';
import { DOMAIN_RULES, isHostVerified, type VerifiedDomain } from '../domains/name.ts';
import { afterLook, cooldownLeft, VERIFY_CAPS_OF, VERIFY_POLICY } from '../domains/policy.ts';
import { pauseOnRevoke, pendingMark, resumeOnConfirm } from '../domains/pause.ts';
import { loadDomain, lockDomains, serialiseCompany, type StoredDomain } from '../domains/store.ts';
import { DOMAIN_VERIFIER, type DomainVerifier, type VerifyOutcome } from '../domains/verifier.ts';
import { PROBE_GATE, type ProbeGate } from '../domains/gate.ts';
import { domainAudit } from '../domains/view.ts';
import { companyEnvIds } from '../services/store.ts';
import { PUBLIC_FEED, type PublicFeed } from '../public/feed.ts';
import { evictDomains } from '../public/domains.ts';
import { evictSnapshots } from '../public/pages.ts';
import { challengeOf, coveredByConfirmed, domainsByName, ensureDomainRow, readCustomDomain } from './domain.ts';
import {
  assertComponentIds,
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

/** The action of the audit entry of step 3 of a look (step 1 records the endpoint id: the stamp). */
const OUTCOME_ACTION = 'statusPages.verifyDomain.outcome';

export const availabilityRate = () => new RateLimiter({ limit: 60, windowMs: 60_000 });
export const STATUS_ORIGIN = Symbol('status.origin');

type PageAnswer = z.input<typeof StatusPageView>;

export function pageView(page: StoredPage, domains: ReadonlyMap<string, StoredDomain>, origin: string | null = null): PageAnswer {
  const row = page.customDomain === null ? undefined : domains.get(page.customDomain);
  return {
    id: page.id,
    name: page.name,
    slug: page.slug,
    public_url: page.customDomain !== null && page.domainVerifiedAt !== null
      ? `https://${page.customDomain}`
      : origin === null ? null : `${origin}/${page.slug}`,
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

export function readOptions(options: unknown): Record<string, unknown> {
  if (typeof options !== 'object' || options === null || Array.isArray(options)) {
    throw new ApiError('validation_failed', 'options must be an object', { field: 'body.options' });
  }
  // The keys the server reads (T-268: the automatic update on a Critical incident) must have their types; every other key is kept.
  const known = StatusPageServerOptions.safeParse(options);
  if (!known.success) {
    const key = known.error.issues[0]?.path[0];
    throw new ApiError('validation_failed', 'an option has the wrong type or length', { field: typeof key === 'string' ? `body.options.${key}` : 'body.options' });
  }
  return { ...(options as Record<string, unknown>) };
}

const pageMoved = (): ApiError => new ApiError('conflict', 'the domain of the page changed meanwhile, see the page');
const domainNotFound = (): ApiError => new ApiError('not_found', 'no such domain');

/** What step 3 of a look holds: the page, its domain row, and for a look that may revoke the covered pages and the other domain rows. */
interface SettleLocks {
  readonly page: StoredPage;
  readonly stored: StoredDomain;
  readonly claims: readonly Claim[];
  readonly others: readonly StoredDomain[];
}

/**
 * Locks of a look that cannot revoke (`verified`, `unreachable`, or `onProofGone: keep`): the page, then for a look that may confirm
 * the company NO KEY UPDATE (T-353: a confirmation resumes paused checks, a change of the count of unconfirmed checks; after the page, as
 * the editor takes it), then its row.
 */
async function lockPageAndRow(tenant: Tenant, pageId: string, domain: string, rowId: string, mayConfirm: boolean): Promise<SettleLocks> {
  const page = await loadPage(tenant, pageId, 'change');
  if (page === null) throw pageNotFound();
  if (page.customDomain !== domain) throw pageMoved();
  if (mayConfirm) await serialiseCompany(tenant);
  const stored = await loadDomain(tenant, rowId, 'check');
  if (stored === null || stored.domain !== domain) throw domainNotFound();
  return { page, stored, claims: [], others: [] };
}

/**
 * Locks of a look that may revoke its row (T-357), the order of T-277 and of the domains screen (domains/claims.ts): every page the
 * row covers, confirmed or not, in id order (the page of the look among them, never locked ahead of the others: a page with a smaller
 * id taken after it would close a cycle with a revoke or a DELETE of the domains screen, which lock the same pages in id order), then
 * the company NO KEY UPDATE (T-353: the pause of checks a revoke plans; after the pages, as a DELETE of the domains screen takes it), then
 * every domain row of the company in id order. Step 3 runs in a transaction of its own: nothing of step 1 is held here.
 */
async function lockForRevoke(tenant: Tenant, pageId: string, domain: string, rowId: string): Promise<SettleLocks> {
  // The name and the method of a row never change: the pages it covers are known before its lock.
  const named = await loadDomain(tenant, rowId, 'none');
  const claims = named === null || named.domain !== domain ? [] : await lockCoveredClaims(tenant, named, DOMAIN_RULES);
  const own = claims.find((claim) => claim.id === pageId);
  if (own === undefined || own.customDomain !== domain) {
    // Not locked as a page under the row: deleted, or its domain changed. A refusal writes nothing, so it needs no lock.
    const page = await loadPage(tenant, pageId, 'none');
    if (page === null) throw pageNotFound();
    if (page.customDomain !== domain) throw pageMoved();
    if (named === null || named.domain !== domain) throw domainNotFound();
    // The page took the name back after the covered pages were read: not among the locked ones.
    throw pageMoved();
  }
  // Locked above (NO KEY UPDATE as a page under the row): this read is the latest committed version.
  const page = await loadPage(tenant, pageId, 'none');
  if (page === null) throw new FoundationError('a locked status page is missing');
  await serialiseCompany(tenant);
  const rows = await lockDomains(tenant);
  const stored = rows.find((row) => row.id === rowId);
  if (stored === undefined) throw domainNotFound();
  return { page, stored, claims, others: rows.filter((row) => row.id !== rowId) };
}

/** The confirmed domains of the company other than the row `rowId`: from the locked `rows` when given, else read now. */
async function otherConfirmed(tenant: Tenant, rowId: string, rows: readonly StoredDomain[] | null): Promise<VerifiedDomain[]> {
  const all = rows ?? [...(await domainsByName(tenant)).values()];
  return confirmedOf(all.filter((row) => row.id !== rowId));
}

const componentsOf = (input: readonly { id?: string | undefined; name: string; service_ids: readonly string[] }[]): ComponentWrite[] =>
  input.map((component) => ({
    ...(component.id === undefined ? {} : { id: component.id.toLowerCase() }),
    name: component.name,
    serviceIds: [...new Set(component.service_ids)],
  }));

@Controller()
export class StatusPagesController {
  constructor(
    @Inject(DATABASE) private readonly database: ApiDatabase,
    @Inject(STATUS_ORIGIN) private readonly origin: string | null,
    @Inject(DOMAIN_VERIFIER) private readonly verifier: DomainVerifier,
    @Inject(PROBE_GATE) private readonly gate: ProbeGate,
    @Inject(PUBLIC_FEED) private readonly feed: PublicFeed,
    @Inject(PROBE_SLOTS) private readonly slots: ProbeSlots,
    @Inject(VERIFY_CAPS_OF) private readonly caps: ProbeCaps,
    // The checks read at a time when a revoke plans its pauses (T-353); the module of the status pages does not provide it.
    @Optional() @Inject(COUNT_SCAN_LIMIT) private readonly scanLimit: number = COUNT_SCAN,
  ) {}

  private readonly availabilityRate = availabilityRate();

  @Route(statusPagesAvailability)
  availability(@Ctx() ctx: RequestContext<typeof statusPagesAvailability>): unknown {
    const wait = this.availabilityRate.hit(tenantOf(ctx).orgId, ctx.now.getTime());
    if (wait !== null) throw new ApiError('rate_limited', 'too many address checks', { headers: { 'retry-after': String(wait) } });
    // Release the request connection before the cross-company RLS lookup, even with a pool of one.
    const { slug } = ctx.query;
    return detached<boolean>({
      caps: { name: 'statusPages.availability', perProcess: 16, perCompany: 4, perCaller: 2, timeoutMs: 5000 },
      probe: () => this.database.lookup('public', slug, async ({ query }) =>
        (await query('SELECT 1 FROM status_pages WHERE slug = $1 LIMIT 1', [slug])).length === 0),
      settle: { kind: 'none', run: (end) => {
        if (end.kind === 'timed_out') throw new ApiError('unavailable', 'address check timed out');
        return { available: end.value };
      } },
    });
  }

  @Route(statusPagesList)
  async list(@Ctx() ctx: RequestContext<typeof statusPagesList>): Promise<unknown> {
    const tenant = tenantOf(ctx);
    await askViewScope(ctx, tenant);
    const limit = ctx.query.limit;
    const rows = await listPages(tenant, decodeCursor(ctx.query.cursor), limit);
    const domains = await domainsByName(tenant);
    return toPage(rows, limit, (row) => ({ at: row.createdAt, id: row.id }), (row) => pageView(row, domains, this.origin));
  }

  @Route(statusPagesCreate)
  async create(@Ctx() ctx: RequestContext<typeof statusPagesCreate>): Promise<unknown> {
    const tenant = tenantOf(ctx);
    const customDomain = readCustomDomain(ctx.body.custom_domain ?? null);
    const options = readOptions(ctx.body.options ?? {});
    const components = componentsOf(ctx.body.components);
    // A new page has no components: an entry that names an id is refused (400) before anything is written.
    assertComponentIds([], components);
    await shareCompany(tenant);
    await assertServicesExist(tenant, components);
    const domain = customDomain === null ? null : await this.claimDomain(ctx, tenant, customDomain);
    const verifiedAt = domain !== null && coveredByConfirmed(await domainsByName(tenant), domain) ? ctx.now : null;
    const id = await guarded(tenant, () => insertPage(tenant, { name: ctx.body.name, slug: ctx.body.slug, customDomain: domain, domainVerifiedAt: verifiedAt, options }));
    await writeComponents(tenant, id, [], components);
    const created = await reloadPage(tenant, id);
    await ctx.audit.record({ objectType: 'status_page', objectId: created.id, after: pageAudit(created) });
    return pageView(created, await domainsByName(tenant), this.origin);
  }

  @Route(statusPagesUpdate)
  async update(@Ctx() ctx: RequestContext<typeof statusPagesUpdate>): Promise<unknown> {
    const tenant = tenantOf(ctx);
    const body = ctx.body;
    const customDomain = body.custom_domain === undefined ? undefined : readCustomDomain(body.custom_domain);
    const options = body.options === undefined ? undefined : readOptions(body.options);
    const components = body.components === undefined ? undefined : componentsOf(body.components);
    await shareCompany(tenant);
    const before = await loadPage(tenant, ctx.params.id, 'change');
    if (before === null) throw pageNotFound();
    if (components !== undefined) {
      assertComponentIds(before.components, components);
      await assertServicesExist(tenant, components);
    }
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
    // The public snapshot and the domain look-up of this process show the change at once (other processes within their 30 s). Both
    // names are dropped whenever set, not only when the domain changed: the look-up maps a name to the slug, which may have changed.
    ctx.afterCommit(() => {
      evictSnapshots([before.slug, after.slug]);
      evictDomains([before.customDomain, after.customDomain]);
    });
    return pageView(after, await domainsByName(tenant), this.origin);
  }

  /**
   * In three steps (app/probe-steps.ts, T-202, like the domains module): (1) in the transaction of the request the page and its domain
   * row are read, the row is made (audited) when missing, a domain a confirmed one covers is answered at once, otherwise the look is
   * stamped on the row (`last_checked_at`: the cooldown for every other request) and audited, then committed; (2) the DNS look-up runs
   * with no transaction, connection or row lock held, under the caps of the look-ups (VERIFY_CAPS_OF, shared with the domains module); (3) a second short
   * transaction writes the outcome only when the page still names the same domain and the row is still there with the stamp of this
   * look (settleLook): page or row gone is 404, the page's domain changed or the row looked at again meanwhile is 409, nothing written.
   */
  @Route(statusPagesVerifyDomain)
  async verifyDomain(@Ctx() ctx: RequestContext<typeof statusPagesVerifyDomain>): Promise<unknown> {
    const tenant = tenantOf(ctx);
    // The gate first, before any lock (domains/gate.ts): a burst is refused at once (429), never queued.
    return this.gate.run(tenant.orgId, ctx.now, async (slot) => {
      const { models, transaction } = tenant;
      await shareCompany(tenant);
      const before = await loadPage(tenant, ctx.params.id, 'change');
      if (before === null) throw pageNotFound();
      const domain = before.customDomain;
      if (domain === null) throw new ApiError('invalid_state', 'the page has no custom domain');
      // A page saved before its domain row existed (or whose row was deleted in the domains screen) gets one now.
      const ensured = await ensureDomainRow(tenant, domain);
      if (ensured.created) await ctx.audit.record({ objectType: 'domain', objectId: ensured.row.id, after: domainAudit(ensured.row) });
      // Locked (company, page, then the row: pages before domain rows, as in step 3), so the cooldown is read after any stamp another
      // request committed.
      const row = await loadDomain(tenant, ensured.row.id, 'check');
      // The unlocked read of ensureDomainRow can lose to a DELETE of the domains screen committed before the lock is granted.
      if (row === null) throw new ApiError('conflict', 'the domain was removed meanwhile, see the domains screen');
      if (coveredByConfirmed(await domainsByName(tenant), domain)) return this.#movePage(tenant, ctx, before, row, true, 'covered', ctx.now);
      const wait = cooldownLeft(row, ctx.now, VERIFY_POLICY);
      if (wait > 0) throw new ApiError('rate_limited', `the domain was looked at a moment ago, try again in ${String(wait)} seconds`, { headers: { 'retry-after': String(wait) } });
      // A look the caps would refuse at the end of this step is refused before the cooldown of its name is counted.
      this.slots.check(this.caps, tenant.orgId, callerOf(ctx.principal));
      slot.claim(row.domain);
      const stamp = ctx.now;
      await models.DomainVerification.update({ lastCheckedAt: stamp }, { where: { id: row.id }, transaction });
      const stamped = (await domainsByName(tenant)).get(domain);
      if (stamped === undefined) throw new FoundationError('a domain written in this transaction is missing');
      await ctx.audit.record({ objectType: 'domain', objectId: row.id, before: domainAudit(row), after: domainAudit(stamped) });
      const request = { domain: row.domain, method: 'dns' as const, challenge: row.challenge };
      return detached<VerifyOutcome>({
        caps: this.caps,
        probe: (signal) => this.verifier.verify(request, signal),
        settle: { kind: 'transaction', run: (end, step) => this.#settleLook(ctx.params.id, domain, row.id, stamp, end, step) },
      });
    });
  }

  /**
   * Step 3 of a look (see verifyDomain): compare-and-set on the page's domain and the stamp of step 1; a look-up out of time is
   * `unreachable`. A look that revokes a confirmed row releases the pages it covered as the domains screen does (T-357, domains/claims.ts).
   */
  async #settleLook(pageId: string, domain: string, rowId: string, stamp: Date, end: ProbeEnd<VerifyOutcome>, step: SettleStep): Promise<unknown> {
    const look: VerifyOutcome = end.kind === 'done' ? end.value : 'unreachable';
    const { tenant } = step;
    await shareCompany(tenant);
    // An outcome that would end a confirmation takes the lock order of T-277 (lockForRevoke); any other locks the page and its row.
    const mayRevoke = afterLook({ verifiedAt: stamp }, look, stamp, VERIFY_POLICY).verifiedAt === null;
    const mayConfirm = look === 'verified';
    const { page, stored, claims, others } = mayRevoke ? await lockForRevoke(tenant, pageId, domain, rowId) : await lockPageAndRow(tenant, pageId, domain, rowId, mayConfirm);
    if (stored.lastCheckedAt === null || stored.lastCheckedAt.getTime() !== stamp.getTime()) {
      throw new ApiError('conflict', 'the domain was looked at again meanwhile, see its latest look');
    }
    const next = afterLook(stored, look, stamp, VERIFY_POLICY);
    const { models, transaction } = tenant;
    const [count] = await models.DomainVerification.update({ verifiedAt: next.verifiedAt }, { where: { id: rowId, lastCheckedAt: stamp }, transaction });
    if (count !== 1) throw new FoundationError('a locked domain row with the stamp of this look was not updated');
    const changed = await loadDomain(tenant, rowId, 'none');
    if (changed === null) throw new FoundationError('a domain written in this transaction is missing');
    const outcome = { action: OUTCOME_ACTION, objectType: 'domain', objectId: rowId, before: domainAudit(stored), after: { ...domainAudit(changed), outcome: look } };
    if (stored.verifiedAt !== null && changed.verifiedAt === null) {
      if (!mayRevoke) throw new FoundationError('a look revoked a domain without the locks of its pages');
      // The row is revoked (T-357, as the domains screen's settleLook): every page it covered that no other confirmed domain of the
      // company covers is released, this page too (audited `statusPages.domain.released`); its names leave the look-up after the COMMIT.
      const released = await releaseClaims(tenant, step.audit, uncoveredClaims(claims, stored, confirmedOf(others), DOMAIN_RULES), { domainId: rowId, reason: 'proof_gone' });
      if (released.length > 0) step.afterCommit(() => evictDomains(released));
      // The cloud checks over the limits of unconfirmed domains pause, as after a revoke of the domains screen (T-353, domains/pause.ts);
      // a company with too many of them leaves the pause to the worker's sweep, marked in the entry of the outcome.
      const paused = await pauseOnRevoke(tenant, step.audit, stored, confirmedOf(others), stamp, this.scanLimit);
      await step.audit.record(paused === 'deferred' ? { ...outcome, after: { ...outcome.after, ...pendingMark(stored) } } : outcome);
      // The page keeps what the release left it: a page another confirmed domain covers stays confirmed.
      const current = await reloadPage(tenant, pageId);
      return this.#movePage(tenant, step, current, changed, current.domainVerifiedAt !== null, look, stamp);
    }
    // A look that leaves its row unconfirmed (it was not confirmed, or `onProofGone: keep`) keeps the page's claim when another
    // confirmed domain of the company covers its name, as the revoke above does: e.g. a parent confirmed meanwhile, the page confirmed
    // through it by a second verify-domain (the covered answer of step 1) while this look-up ran. On a look that may revoke every
    // domain row is locked; otherwise the rows are read unlocked, which is safe under the lock of this page: every change that ends a
    // confirmation (a revoke or DELETE of the domains screen, this settle, the worker's sweep) locks the pages it covers, this one
    // among them, before it writes its row, so it either committed before this page was locked or re-reads the page after this COMMIT.
    await step.audit.record(outcome);
    if (stored.verifiedAt === null && changed.verifiedAt !== null) {
      if (!mayConfirm) throw new FoundationError('a look confirmed a domain without the lock of its company');
      // Paused checks this confirmation covers again resume (T-353, domains/pause.ts).
      await resumeOnConfirm(tenant, step.audit, changed, confirmedOf([...(await domainsByName(tenant)).values()]));
    }
    const kept = changed.verifiedAt === null && page.domainVerifiedAt !== null && isHostVerified(await otherConfirmed(tenant, rowId, mayRevoke ? others : null), domain, DOMAIN_RULES);
    return this.#movePage(tenant, step, page, changed, changed.verifiedAt !== null || kept, look, stamp);
  }

  /**
   * `unreachable` keeps what the page had; a proof found or gone moves the page with its domain row. Writes, audits and answers. A
   * move drops the name from the domain look-up of this process after the COMMIT of `on` (step 1, or step 3 of a look): a lost proof
   * is 404 on the next look-up here, not after 30 s (other processes within their 30 s).
   */
  async #movePage(
    tenant: Tenant,
    on: { readonly audit: AuditRecorder; afterCommit(callback: () => void): void },
    before: StoredPage,
    row: StoredDomain,
    verified: boolean,
    outcome: string,
    now: Date,
  ): Promise<unknown> {
    const { audit } = on;
    const pageVerifiedAt = outcome === 'unreachable' ? before.domainVerifiedAt : verified ? (before.domainVerifiedAt ?? now) : null;
    if (pageVerifiedAt !== before.domainVerifiedAt) {
      await guarded(tenant, () => updatePage(tenant, before.id, { domainVerifiedAt: pageVerifiedAt }));
      on.afterCommit(() => evictDomains([before.customDomain]));
    }
    const after = await reloadPage(tenant, before.id);
    await audit.record({ objectType: 'status_page', objectId: after.id, before: pageAudit(before), after: { ...pageAudit(after), outcome } });
    return { verified: after.domainVerifiedAt !== null, domain_verified_at: after.domainVerifiedAt?.toISOString() ?? null, challenge: challengeOf(row) };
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

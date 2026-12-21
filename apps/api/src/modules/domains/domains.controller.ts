// Domains whose ownership a company confirms (BUSINESS_LOGIC 12): list, start (a challenge for DNS TXT or a file), look now, forget.
// Who: viewing is the company-level `view`; the changes are DOMAINS_MANAGE (descriptors.ts, open). A member limited to some
// environments is refused centrally (both are company-wide). Every change is audited in the transaction of the request; the outcome of a
// look in the short transaction that writes it (step 3 of app/probe-steps.ts).
import { Controller, Inject } from '@nestjs/common';
import { ApiError, callerOf, Ctx, detached, FoundationError, PROBE_SLOTS, type ProbeCaps, type ProbeEnd, type ProbeSlots, type RequestContext, Route, type SettleStep } from '../../app/index.ts';
import { COUNT_SCAN_LIMIT } from '../checks/unverified.ts';
import { evictDomains } from '../public/domains.ts';
import { enforceReach } from '../services/reach.ts';
import { companyEnvIds } from '../services/store.ts';
import { newChallenge, TXT_PREFIX } from './challenge.ts';
import { type Claim, confirmedOf, lockCoveredClaims, releaseClaims, uncoveredClaims } from './claims.ts';
import { domainsCreate, domainsDelete, domainsList, domainsVerify, MAX_DOMAINS } from './descriptors.ts';
import { PROBE_GATE, type ProbeGate } from './gate.ts';
import { DOMAIN_RULES, MAX_DOMAIN_LENGTH, parseDomain } from './name.ts';
import { PAUSE_PENDING, pauseOnRevoke, resumeOnConfirm } from './pause.ts';
import { afterLook, cooldownLeft, VERIFY_CAPS_OF, VERIFY_POLICY } from './policy.ts';
import { loadDomain, loadDomains, lockDomains, serialiseCompany, shareCompany, type StoredDomain, type Tenant } from './store.ts';
import { DOMAIN_VERIFIER, type DomainVerifier, type VerifyOutcome } from './verifier.ts';
import { domainAudit, domainView } from './view.ts';

const notFound = (): ApiError => new ApiError('not_found', 'no such domain');

const REFUSALS = {
  domain_invalid: 'not a domain name of the public internet',
  domain_unicode: 'domains with non-Latin letters are not accepted yet',
  domain_special_use: 'a special-use or internal domain cannot be confirmed',
} as const;

function tenantOf(ctx: RequestContext): Tenant {
  if (ctx.tenant === null) throw new FoundationError('a company route runs in a tenant scope');
  return ctx.tenant;
}

async function reload(tenant: Tenant, id: string): Promise<StoredDomain> {
  const row = await loadDomain(tenant, id, 'none');
  if (row === null) throw new FoundationError('a domain written in this transaction is missing');
  return row;
}

/** The action of the audit entry of step 3 (the outcome written); step 1 records `domains.verify` (the stamp of the look). */
export const OUTCOME_ACTION = 'domains.verify.outcome';

/**
 * Step 3 of a look: compare-and-set on the stamp of step 1. A row deleted meanwhile is not found (nothing written); a row stamped
 * again by a later look belongs to that look (409, nothing written). A look-up that ran out of time is `unreachable`. A look that
 * revokes the row pauses the cloud checks over the limits of unconfirmed domains, one that confirms it resumes the paused checks it
 * covers again (T-353, pause.ts); `page` is the number of checks read at a time (COUNT_SCAN_LIMIT).
 */
export async function settleLook(id: string, stamp: Date, end: ProbeEnd<VerifyOutcome>, step: SettleStep, page: number): Promise<unknown> {
  const outcome: VerifyOutcome = end.kind === 'done' ? end.value : 'unreachable';
  const { tenant } = step;
  await shareCompany(tenant);
  // An outcome that would end a confirmation takes the lock order of T-277 (claims.ts): the pages the row covers, the company NO KEY
  // UPDATE (as a DELETE takes it, after the pages: no save of a check passes the count of unconfirmed checks while the pause is
  // planned), then every domain row of the company. One that may confirm takes the company NO KEY UPDATE and then the row (resuming
  // checks is a change of the count as well). `unreachable` changes nothing and locks the row alone.
  const mayRevoke = afterLook({ verifiedAt: stamp }, outcome, stamp, VERIFY_POLICY).verifiedAt === null;
  const mayConfirm = outcome === 'verified';
  let row: StoredDomain | null;
  let claims: Claim[] = [];
  let others: StoredDomain[] = [];
  if (mayRevoke) {
    // The name and the method of a row never change: the pages it covers are known before its lock.
    const named = await loadDomain(tenant, id, 'none');
    if (named === null) throw notFound();
    claims = await lockCoveredClaims(tenant, named, DOMAIN_RULES);
    await serialiseCompany(tenant);
    const rows = await lockDomains(tenant);
    row = rows.find((entry) => entry.id === id) ?? null;
    others = rows.filter((entry) => entry.id !== id);
  } else {
    if (mayConfirm) await serialiseCompany(tenant);
    row = await loadDomain(tenant, id, 'check');
  }
  if (row === null) throw notFound();
  if (row.lastCheckedAt === null || row.lastCheckedAt.getTime() !== stamp.getTime()) throw new ApiError('conflict', 'the domain was looked at again meanwhile, see its latest look');
  const next = afterLook(row, outcome, stamp, VERIFY_POLICY);
  const { models, transaction } = tenant;
  const [count] = await models.DomainVerification.update({ verifiedAt: next.verifiedAt }, { where: { id, lastCheckedAt: stamp }, transaction });
  if (count !== 1) throw new FoundationError('a locked domain row with the stamp of this look was not updated');
  const after = await reload(tenant, id);
  const entry = { action: OUTCOME_ACTION, objectType: 'domain', objectId: id, before: domainAudit(row), after: { ...domainAudit(after), outcome } };
  let pending = false;
  if (row.verifiedAt !== null && after.verifiedAt === null) {
    if (!mayRevoke) throw new FoundationError('a look revoked a domain without the locks of its pages');
    const released = await releaseClaims(tenant, step.audit, uncoveredClaims(claims, row, confirmedOf(others), DOMAIN_RULES), { domainId: id, reason: 'proof_gone' });
    if (released.length > 0) step.afterCommit(() => evictDomains(released));
    // A company with more checks a revoke may pause than `page`: the worker's sweep pauses them, marked in the entry of the outcome.
    pending = (await pauseOnRevoke(tenant, step.audit, row, confirmedOf(others), stamp, page)) === 'deferred';
  }
  await step.audit.record(pending ? { ...entry, after: { ...entry.after, checks_pause: PAUSE_PENDING } } : entry);
  if (row.verifiedAt === null && after.verifiedAt !== null) {
    if (!mayConfirm) throw new FoundationError('a look confirmed a domain without the lock of its company');
    await resumeOnConfirm(tenant, step.audit, after, confirmedOf(await loadDomains(tenant)));
  }
  return { outcome, domain: domainView(after) };
}

@Controller()
export class DomainsController {
  constructor(
    @Inject(DOMAIN_VERIFIER) private readonly verifier: DomainVerifier,
    @Inject(PROBE_GATE) private readonly gate: ProbeGate,
    @Inject(PROBE_SLOTS) private readonly slots: ProbeSlots,
    @Inject(VERIFY_CAPS_OF) private readonly caps: ProbeCaps,
    @Inject(COUNT_SCAN_LIMIT) private readonly scanLimit: number,
  ) {}

  @Route(domainsList)
  async list(@Ctx() ctx: RequestContext<typeof domainsList>): Promise<unknown> {
    return (await loadDomains(tenantOf(ctx))).map(domainView);
  }

  @Route(domainsCreate)
  async create(@Ctx() ctx: RequestContext<typeof domainsCreate>): Promise<unknown> {
    const tenant = tenantOf(ctx);
    const parsed = parseDomain(ctx.body.domain, DOMAIN_RULES);
    if (!parsed.ok) throw new ApiError('validation_failed', REFUSALS[parsed.reason], { field: 'body.domain' });
    const { domain } = parsed;
    const { method } = ctx.body;
    // The TXT record is a name below the domain: together they must stay a valid DNS name.
    if (method === 'dns' && TXT_PREFIX.length + 1 + domain.length > MAX_DOMAIN_LENGTH) {
      throw new ApiError('validation_failed', 'the domain is too long for a DNS record below it', { field: 'body.domain' });
    }
    // Creations of one company one after the other: the count and the duplicate check cannot both pass for two requests.
    await serialiseCompany(tenant);
    const existing = await loadDomains(tenant);
    if (existing.some((row) => row.domain === domain)) throw new ApiError('conflict', 'the company already has this domain', { field: 'body.domain' });
    if (existing.length >= MAX_DOMAINS) throw new ApiError('limit_reached', `a company has at most ${String(MAX_DOMAINS)} domains`);
    const { models, transaction, orgId } = tenant;
    const row = await models.DomainVerification.create({ orgId, domain, method, challenge: newChallenge() }, { transaction });
    const created = await reload(tenant, row.id);
    await ctx.audit.record({ objectType: 'domain', objectId: created.id, after: domainAudit(created) });
    return domainView(created);
  }

  /**
   * In three steps (app/probe-steps.ts, T-202): (1) in the transaction of the request the look is stamped on the row (`last_checked_at`,
   * which starts its cooldown for every other request at once) and audited, then committed; (2) the look-up runs with no transaction or
   * connection held, under VERIFY_CAPS (`caps`, module.ts); (3) a second short transaction writes the outcome only when the row is still there with the
   * stamp of this look (settleLook).
   */
  @Route(domainsVerify)
  async verify(@Ctx() ctx: RequestContext<typeof domainsVerify>): Promise<unknown> {
    const tenant = tenantOf(ctx);
    // The rate and the cooldown of the name first, before any lock: a burst is refused at once (429), never queued (gate.ts).
    return this.gate.run(tenant.orgId, ctx.now, async (slot) => {
      // The company (the audit entry names it), then the row: one stamp at a time per domain across processes, the second sees the first.
      await shareCompany(tenant);
      const stored = await loadDomain(tenant, ctx.params.id, 'check');
      if (stored === null) throw notFound();
      const wait = cooldownLeft(stored, ctx.now, VERIFY_POLICY);
      if (wait > 0) throw new ApiError('rate_limited', `the domain was looked at a moment ago, try again in ${String(wait)} seconds`, { headers: { 'retry-after': String(wait) } });
      // A look the caps would refuse at the end of this step is refused before the cooldown of its name is counted (in memory, not
      // undone by the rollback of the refusal).
      this.slots.check(this.caps, tenant.orgId, callerOf(ctx.principal));
      // The cooldown of the name: a domain deleted and created again is the same name for the target.
      slot.claim(stored.domain);
      const stamp = ctx.now;
      const { models, transaction } = tenant;
      await models.DomainVerification.update({ lastCheckedAt: stamp }, { where: { id: stored.id }, transaction });
      const stamped = await reload(tenant, stored.id);
      await ctx.audit.record({ objectType: 'domain', objectId: stored.id, before: domainAudit(stored), after: domainAudit(stamped) });
      const request = { domain: stored.domain, method: stored.method, challenge: stored.challenge };
      return detached<VerifyOutcome>({
        caps: this.caps,
        probe: (signal) => this.verifier.verify(request, signal),
        settle: { kind: 'transaction', run: (end, step) => settleLook(stored.id, stamp, end, step, this.scanLimit) },
      });
    });
  }

  /**
   * Forgets a domain. A confirmed one covered hosts that its checks may reach: after the row is gone the cloud checks that now reach a
   * host no confirmed domain covers are judged by the limits of unconfirmed domains as a saved check is (services/reach.ts, Q-06); a
   * refusal (`domain_not_verified`, `limit_reached`, the errors of the checks module) keeps the domain. Locks (T-277, claims.ts): the
   * company KEY SHARE, the pages the row covers, then the company NO KEY UPDATE (as a save of a check takes it, so that no save can
   * pass the count meanwhile), every domain row of the company, and the deleted row FOR UPDATE. The company is serialised only after
   * the pages: the status editor holds a page and then takes the company NO KEY UPDATE (status/domain.ts ensureDomainRow), so the
   * other way round the two would deadlock. A row that is not confirmed (never, or revoked by a look or the worker's sweep) is deleted
   * without a judgement: it covers nothing, and the checks over the limits its revoke left were paused then (T-353, pause.ts); a
   * confirmation of any domain that covers them resumes them.
   */
  @Route(domainsDelete)
  async remove(@Ctx() ctx: RequestContext<typeof domainsDelete>): Promise<undefined> {
    const tenant = tenantOf(ctx);
    const { id } = ctx.params;
    await shareCompany(tenant);
    // The pages the row covers, also for a row not confirmed yet (a look may confirm it before its lock is granted).
    const named = await loadDomain(tenant, id, 'none');
    if (named === null) throw notFound();
    const claims = await lockCoveredClaims(tenant, named, DOMAIN_RULES);
    await serialiseCompany(tenant);
    const others = (await lockDomains(tenant)).filter((entry) => entry.id !== id);
    const stored = await loadDomain(tenant, id, 'delete');
    if (stored === null) throw notFound();
    const { models, transaction } = tenant;
    const remaining = confirmedOf(others);
    const verifiedBefore = stored.verifiedAt === null ? null : [...remaining, { domain: stored.domain, method: stored.method }];
    await models.DomainVerification.destroy({ where: { id: stored.id }, transaction });
    if (verifiedBefore !== null) {
      await enforceReach(tenant, { candidates: 'company', hostsBefore: null, verifiedBefore, companyEnvIds: await companyEnvIds(tenant), scan: this.scanLimit });
    }
    await ctx.audit.record({ objectType: 'domain', objectId: stored.id, before: domainAudit(stored) });
    if (stored.verifiedAt !== null) {
      // After the judgement of the checks: a refusal there keeps the domain and every claim it covered (the whole request rolls back).
      const released = await releaseClaims(tenant, ctx.audit, uncoveredClaims(claims, stored, remaining, DOMAIN_RULES), { domainId: stored.id, reason: 'domain_deleted' });
      if (released.length > 0) ctx.afterCommit(() => evictDomains(released));
    }
    return undefined;
  }
}

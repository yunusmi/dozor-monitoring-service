// Domains whose ownership a company confirms (BUSINESS_LOGIC 12): list, start (a challenge for DNS TXT or a file), look now, forget.
// Who: viewing is the company-level `view`; the changes are DOMAINS_MANAGE (descriptors.ts, open). A member limited to some
// environments is refused centrally (both are company-wide). Every change is audited in the transaction of the request.
import { Controller, Inject } from '@nestjs/common';
import { ApiError, Ctx, FoundationError, type RequestContext, Route } from '../../app/index.ts';
import { newChallenge, TXT_PREFIX } from './challenge.ts';
import { domainsCreate, domainsDelete, domainsList, domainsVerify, MAX_DOMAINS } from './descriptors.ts';
import { PROBE_GATE, type ProbeGate } from './gate.ts';
import { DOMAIN_RULES, MAX_DOMAIN_LENGTH, parseDomain } from './name.ts';
import { afterLook, cooldownLeft, VERIFY_POLICY } from './policy.ts';
import { loadDomain, loadDomains, serialiseCompany, shareCompany, type StoredDomain, type Tenant } from './store.ts';
import { DOMAIN_VERIFIER, type DomainVerifier } from './verifier.ts';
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

@Controller()
export class DomainsController {
  constructor(
    @Inject(DOMAIN_VERIFIER) private readonly verifier: DomainVerifier,
    @Inject(PROBE_GATE) private readonly gate: ProbeGate,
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

  @Route(domainsVerify)
  async verify(@Ctx() ctx: RequestContext<typeof domainsVerify>): Promise<unknown> {
    const tenant = tenantOf(ctx);
    // The gate first, before any lock: a look-up holds the connection and the row for up to the probe time-out, so a burst is refused
    // at once (429), never queued on the pool or on the row (gate.ts).
    return this.gate.run(tenant.orgId, ctx.now, async (slot) => {
      // The company (the audit entry names it), then the row: one look at a time per domain across processes, the second sees the first.
      await shareCompany(tenant);
      const stored = await loadDomain(tenant, ctx.params.id, 'check');
      if (stored === null) throw notFound();
      const wait = cooldownLeft(stored, ctx.now, VERIFY_POLICY);
      if (wait > 0) throw new ApiError('rate_limited', `the domain was looked at a moment ago, try again in ${String(wait)} seconds`, { headers: { 'retry-after': String(wait) } });
      // The cooldown of the name: a domain deleted and created again is the same name for the target.
      slot.claim(stored.domain);
      const outcome = await this.verifier.verify({ domain: stored.domain, method: stored.method, challenge: stored.challenge });
      const next = afterLook(stored, outcome, ctx.now, VERIFY_POLICY);
      const { models, transaction } = tenant;
      await models.DomainVerification.update({ verifiedAt: next.verifiedAt, lastCheckedAt: next.lastCheckedAt }, { where: { id: stored.id }, transaction });
      const after = await reload(tenant, stored.id);
      await ctx.audit.record({ objectType: 'domain', objectId: after.id, before: domainAudit(stored), after: { ...domainAudit(after), outcome } });
      return { outcome, domain: domainView(after) };
    });
  }

  @Route(domainsDelete)
  async remove(@Ctx() ctx: RequestContext<typeof domainsDelete>): Promise<undefined> {
    const tenant = tenantOf(ctx);
    await shareCompany(tenant);
    const stored = await loadDomain(tenant, ctx.params.id, 'delete');
    if (stored === null) throw notFound();
    const { models, transaction } = tenant;
    await models.DomainVerification.destroy({ where: { id: stored.id }, transaction });
    await ctx.audit.record({ objectType: 'domain', objectId: stored.id, before: domainAudit(stored) });
    return undefined;
  }
}

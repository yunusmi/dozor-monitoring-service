// Endpoints of T-086 that @dozor/contracts does not have yet. TODO-contracts: move them to packages/contracts (a `domains` area) and
// drop this file. The paths follow API.md (a company by the X-Dozor-Org header, Q-46).
import { z } from 'zod';
import { NONE, NoContent, Timestamp, USER, Uuid, defineEndpoint, list, text } from '@dozor/contracts/common';

/** At most this many domains per company, confirmed or not: the list has no pages. Not in the spec, a bound of the server. */
export const MAX_DOMAINS = 100;

export const DOMAIN_METHODS = ['dns', 'file'] as const;
export const DomainMethod = z.enum(DOMAIN_METHODS);
export const VERIFY_OUTCOMES = ['verified', 'not_found', 'unreachable'] as const;

/**
 * Open (not in the spec): who confirms a domain. Until answered: owner and admin through `org.settings`, the same people as the
 * domain of a status page (Q-34 8). Viewing is the company-level `view`.
 */
export const DOMAINS_MANAGE = 'org.settings' as const;

const IdParams = z.strictObject({ id: Uuid });

/** What the customer publishes: the TXT record (`target` is its name) or the file (`target` is its https URL). */
export const DomainInstructions = z.object({ method: DomainMethod, target: text(600, 1), content: text(200, 1) });

export const Domain = z.object({
  id: Uuid,
  /** Lower case ASCII, without the final dot. */
  domain: text(253, 1),
  method: DomainMethod,
  verified: z.boolean(),
  verified_at: Timestamp.nullable(),
  last_checked_at: Timestamp.nullable(),
  created_at: Timestamp,
  instructions: DomainInstructions,
});

export const CreateDomainRequest = z.strictObject({ domain: text(254, 1), method: DomainMethod });

export const VerifyDomainAnswer = z.object({
  /** `verified`: the proof was found now. `not_found`: the name answered without it. `unreachable`: no usable answer, try later. */
  outcome: z.enum(VERIFY_OUTCOMES),
  domain: Domain,
});

export const domainsList = defineEndpoint({
  ...NONE,
  id: 'domains.list',
  action: 'view',
  method: 'GET',
  path: '/api/v1/domains',
  auth: USER,
  response: list(Domain, MAX_DOMAINS),
  summary: 'Domains of the company and whether their ownership is confirmed',
});

export const domainsCreate = defineEndpoint({
  ...NONE,
  id: 'domains.create',
  action: DOMAINS_MANAGE,
  minRole: 'admin',
  method: 'POST',
  path: '/api/v1/domains',
  auth: USER,
  body: CreateDomainRequest,
  response: Domain,
  summary: 'Start confirming the ownership of a domain (DNS TXT or a file)',
});

export const domainsVerify = defineEndpoint({
  ...NONE,
  id: 'domains.verify',
  action: DOMAINS_MANAGE,
  minRole: 'admin',
  method: 'POST',
  path: '/api/v1/domains/{id}/verify',
  auth: USER,
  params: IdParams,
  response: VerifyDomainAnswer,
  status: 200,
  summary: 'Look for the proof of a domain now',
});

export const domainsDelete = defineEndpoint({
  ...NONE,
  id: 'domains.delete',
  action: DOMAINS_MANAGE,
  minRole: 'admin',
  method: 'DELETE',
  path: '/api/v1/domains/{id}',
  auth: USER,
  params: IdParams,
  response: NoContent,
  status: 204,
  summary: 'Forget a domain (its checks fall under the limits of unconfirmed domains again)',
});

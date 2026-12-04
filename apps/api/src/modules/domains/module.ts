// Confirmed ownership of domains and the limits of unconfirmed ones (T-086, BUSINESS_LOGIC 12). See README.md.
import { Module, type Type } from '@nestjs/common';
import type { ApiModuleDefinition } from '../../app/index.ts';
import { DomainsController } from './domains.controller.ts';
import { PROBE_SETTINGS } from './policy.ts';
import { DOMAIN_VERIFIER, type DomainVerifier, productionVerifier } from './verifier.ts';

/** The Nest module with a given verifier: the running API uses the real one, tests their own. */
export function domainsModule(verifier: DomainVerifier): Type<unknown> {
  @Module({ controllers: [DomainsController], providers: [{ provide: DOMAIN_VERIFIER, useValue: verifier }] })
  class DomainsModule {}
  return DomainsModule;
}

export const apiModule: ApiModuleDefinition = { name: 'domains', module: domainsModule(productionVerifier(PROBE_SETTINGS)) };

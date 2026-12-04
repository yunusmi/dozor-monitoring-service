// Confirmed ownership of domains and the limits of unconfirmed ones (T-086, BUSINESS_LOGIC 12). See README.md.
import { Module, type Type } from '@nestjs/common';
import type { ApiModuleDefinition } from '../../app/index.ts';
import { DomainsController } from './domains.controller.ts';
import { PROBE_GATE, ProbeGate } from './gate.ts';
import { PROBE_SETTINGS, VERIFY_POLICY } from './policy.ts';
import { DOMAIN_VERIFIER, type DomainVerifier, productionVerifier } from './verifier.ts';

/** The Nest module with a given verifier (and gate): the running API uses the real ones, tests their own. */
export function domainsModule(verifier: DomainVerifier, gate: ProbeGate = new ProbeGate(VERIFY_POLICY, PROBE_SETTINGS.timeoutMs)): Type<unknown> {
  @Module({
    controllers: [DomainsController],
    providers: [
      { provide: DOMAIN_VERIFIER, useValue: verifier },
      { provide: PROBE_GATE, useValue: gate },
    ],
  })
  class DomainsModule {}
  return DomainsModule;
}

export const apiModule: ApiModuleDefinition = { name: 'domains', module: domainsModule(productionVerifier(PROBE_SETTINGS)) };

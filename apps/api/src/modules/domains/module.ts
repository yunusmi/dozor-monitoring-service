// Confirmed ownership of domains and the limits of unconfirmed ones (T-086, BUSINESS_LOGIC 12). See README.md.
import { Module, type Type } from '@nestjs/common';
import type { ApiModuleDefinition, ProbeCaps } from '../../app/index.ts';
import { COUNT_SCAN, COUNT_SCAN_LIMIT } from '../checks/unverified.ts';
import { DomainsController } from './domains.controller.ts';
import { PROBE_GATE, type ProbeGate, VERIFY_GATE } from './gate.ts';
import { PROBE_SETTINGS, VERIFY_CAPS, VERIFY_CAPS_OF } from './policy.ts';
import { DOMAIN_VERIFIER, type DomainVerifier, productionVerifier } from './verifier.ts';

/**
 * The Nest module with a given verifier (and gate, and caps of the look-ups, and the scan of the count of unconfirmed checks when a
 * confirmed domain is deleted): the running API uses the real ones, tests their own. The gate and the caps default to the objects
 * the status pages module uses too (VERIFY_GATE, VERIFY_CAPS: one budget of looks per process for both routes, T-272).
 */
export function domainsModule(verifier: DomainVerifier, gate: ProbeGate = VERIFY_GATE, caps: ProbeCaps = VERIFY_CAPS, scanLimit: number = COUNT_SCAN): Type<unknown> {
  @Module({
    controllers: [DomainsController],
    providers: [
      { provide: DOMAIN_VERIFIER, useValue: verifier },
      { provide: PROBE_GATE, useValue: gate },
      { provide: VERIFY_CAPS_OF, useValue: caps },
      { provide: COUNT_SCAN_LIMIT, useValue: scanLimit },
    ],
  })
  class DomainsModule {}
  return DomainsModule;
}

export const apiModule: ApiModuleDefinition = { name: 'domains', module: domainsModule(productionVerifier(PROBE_SETTINGS)) };

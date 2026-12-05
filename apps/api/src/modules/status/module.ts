// The status page editor (T-090, P1): pages, components, the live preview and the proof of the custom domain. See README.md here.
import { Module, type Type } from '@nestjs/common';
import type { ApiModuleDefinition, ProbeCaps } from '../../app/index.ts';
import { PROBE_GATE, ProbeGate } from '../domains/gate.ts';
import { PROBE_SETTINGS, VERIFY_CAPS, VERIFY_CAPS_OF, VERIFY_POLICY } from '../domains/policy.ts';
import { DOMAIN_VERIFIER, type DomainVerifier, productionVerifier } from '../domains/verifier.ts';
import { FEED_PARAMS, PUBLIC_FEED, PublicFeed } from '../public/feed.ts';
import { StatusPagesController } from './status.controller.ts';

/**
 * The module with a given verifier (tests give a stand-in). The look-ups are capped together with those of the domains module
 * (VERIFY_CAPS: one kind of slots per process); only the gate is its own, so the rate before the stamp is counted per module
 * (README, known gaps).
 */
export function statusModule(
  verifier: DomainVerifier,
  gate: ProbeGate = new ProbeGate(VERIFY_POLICY, PROBE_SETTINGS.timeoutMs),
  feed: PublicFeed = new PublicFeed(FEED_PARAMS),
  caps: ProbeCaps = VERIFY_CAPS,
): Type<unknown> {
  @Module({
    controllers: [StatusPagesController],
    providers: [
      { provide: DOMAIN_VERIFIER, useValue: verifier },
      { provide: PROBE_GATE, useValue: gate },
      { provide: PUBLIC_FEED, useValue: feed },
      { provide: VERIFY_CAPS_OF, useValue: caps },
    ],
  })
  class StatusModule {}
  return StatusModule;
}

export const apiModule: ApiModuleDefinition = { name: 'status', module: statusModule(productionVerifier(PROBE_SETTINGS)) };

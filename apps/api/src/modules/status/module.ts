// The status page editor (T-090, P1): pages, components, the live preview and the proof of the custom domain. See README.md here.
import { Module, type Type } from '@nestjs/common';
import type { ApiModuleDefinition } from '../../app/index.ts';
import { PROBE_GATE, ProbeGate } from '../domains/gate.ts';
import { PROBE_SETTINGS, VERIFY_POLICY } from '../domains/policy.ts';
import { DOMAIN_VERIFIER, type DomainVerifier, productionVerifier } from '../domains/verifier.ts';
import { FEED_PARAMS, PUBLIC_FEED, PublicFeed } from '../public/feed.ts';
import { StatusPagesController } from './status.controller.ts';

/**
 * The module with a given verifier (tests give a stand-in). Its gate is its own: the domains module keeps its gate private, so a
 * process runs up to VERIFY_POLICY.probesAtOnce look-ups for each of the two modules (README, known gaps).
 */
export function statusModule(verifier: DomainVerifier, gate: ProbeGate = new ProbeGate(VERIFY_POLICY, PROBE_SETTINGS.timeoutMs), feed: PublicFeed = new PublicFeed(FEED_PARAMS)): Type<unknown> {
  @Module({
    controllers: [StatusPagesController],
    providers: [
      { provide: DOMAIN_VERIFIER, useValue: verifier },
      { provide: PROBE_GATE, useValue: gate },
      { provide: PUBLIC_FEED, useValue: feed },
    ],
  })
  class StatusModule {}
  return StatusModule;
}

export const apiModule: ApiModuleDefinition = { name: 'status', module: statusModule(productionVerifier(PROBE_SETTINGS)) };

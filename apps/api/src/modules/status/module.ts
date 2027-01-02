// The status page editor (T-090, P1): pages, components, the live preview and the proof of the custom domain. See README.md here.
import { Module, type Type } from '@nestjs/common';
import type { ApiModuleDefinition, ProbeCaps } from '../../app/index.ts';
import { PROBE_GATE, type ProbeGate, VERIFY_GATE } from '../domains/gate.ts';
import { PROBE_SETTINGS, VERIFY_CAPS, VERIFY_CAPS_OF } from '../domains/policy.ts';
import { DOMAIN_VERIFIER, type DomainVerifier, productionVerifier } from '../domains/verifier.ts';
import { FEED_PARAMS, PUBLIC_FEED, PublicFeed } from '../public/feed.ts';
import { publicSettingsFromEnv } from '../public/settings.ts';
import { STATUS_ORIGIN, StatusPagesController } from './status.controller.ts';

/**
 * The module with a given verifier (tests give a stand-in). The looks share the gate and the caps of the domains module (VERIFY_GATE,
 * VERIFY_CAPS, T-272): the rate, the cooldown of a name and the looks at once count for both routes together in a process.
 */
export function statusModule(
  verifier: DomainVerifier,
  gate: ProbeGate = VERIFY_GATE,
  feed: PublicFeed = new PublicFeed(FEED_PARAMS),
  caps: ProbeCaps = VERIFY_CAPS,
  origin: string | null = publicSettingsFromEnv(process.env, null).publicUrl,
): Type<unknown> {
  @Module({
    controllers: [StatusPagesController],
    providers: [
      { provide: STATUS_ORIGIN, useValue: origin },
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

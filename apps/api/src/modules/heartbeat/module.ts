// Heartbeat receiver (X5, T-074): the four signals of a cron job, the `path_token` authenticator and the address window of the pings.
import { Inject, type MiddlewareConsumer, Module, type NestModule } from '@nestjs/common';
import type { ApiModuleDefinition } from '../../app/index.ts';
import { CLOCK, type Clock } from '../../app/index.ts';
import { HEARTBEAT_LIMITS, PathTokenAuthenticator } from './authenticator.ts';
import { HeartbeatController } from './heartbeat.controller.ts';
import { addressGate, DEFAULT_RULES, HeartbeatLimits, type HeartbeatRules } from './limits.ts';

/** The module with the given limits (tests use small ones); `apiModule` has the defaults. */
export function heartbeatModule(rules: HeartbeatRules = DEFAULT_RULES): ApiModuleDefinition {
  @Module({
    controllers: [HeartbeatController],
    providers: [{ provide: HEARTBEAT_LIMITS, useFactory: () => new HeartbeatLimits(rules) }, PathTokenAuthenticator],
    exports: [PathTokenAuthenticator],
  })
  class HeartbeatModule implements NestModule {
    constructor(
      @Inject(HEARTBEAT_LIMITS) private readonly limits: HeartbeatLimits,
      @Inject(CLOCK) private readonly clock: Clock,
    ) {}

    configure(consumer: MiddlewareConsumer): void {
      // Before the guard: a ping of an unknown token is counted like any other.
      consumer.apply(addressGate(this.limits, this.clock)).forRoutes(HeartbeatController);
    }
  }
  return { name: 'heartbeat', module: HeartbeatModule, authenticators: [PathTokenAuthenticator] };
}

export const apiModule: ApiModuleDefinition = heartbeatModule();

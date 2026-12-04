// Realtime: the WebSocket gateway `/ws` and the publish API of events (REALTIME). See README.md here.
import { Global, Module, type Type } from '@nestjs/common';
import {
  type ApiDatabase,
  AUTHENTICATORS,
  type Authenticator,
  CLOCK,
  type Clock,
  DATABASE,
  LIMITERS,
  LOGGER,
  type Logger,
  type RequestLimiters,
} from '../../app/index.ts';
import { DatabaseAccess } from './access.ts';
import { InProcessBus, type RealtimeBus } from './bus.ts';
import { defineGateway, HUB } from './gateway.ts';
import { RealtimeHub } from './hub.ts';
import { DEFAULT_OPTIONS, type RealtimeOptions } from './protocol.ts';
import { REALTIME, RealtimePublisher } from './publisher.ts';

export { REALTIME, type CommitHook, type EventScope, type Realtime } from './publisher.ts';

export const REALTIME_BUS = Symbol('dozor.realtime.bus');

/**
 * The module for a set of options. Global: every module may inject REALTIME without importing this one. The bus is a provider of its
 * own, so that T-035 replaces the in-process bus by the RabbitMQ one in this file only.
 */
export function defineWsModule(options: RealtimeOptions = DEFAULT_OPTIONS): Type<unknown> {
  const Gateway = defineGateway(options);
  class WsModule {}
  Module({
    providers: [
      {
        provide: REALTIME_BUS,
        useFactory: (logger: Logger): RealtimeBus => new InProcessBus((error) => logger.error('ws.bus_listener_failed', error)),
        inject: [LOGGER],
      },
      {
        provide: REALTIME,
        useFactory: (bus: RealtimeBus, logger: Logger) => new RealtimePublisher(bus, (error) => logger.error('ws.after_commit_failed', error)),
        inject: [REALTIME_BUS, LOGGER],
      },
      {
        provide: HUB,
        useFactory: (
          authenticators: readonly Authenticator[],
          database: ApiDatabase,
          logger: Logger,
          clock: Clock,
          limiters: RequestLimiters,
          bus: RealtimeBus,
        ) => {
          // The authenticators of all modules, collected and exported by the global foundation module.
          return new RealtimeHub(
            { access: new DatabaseAccess(authenticators, database, { maxInFlight: options.maxChecksInFlight, maxWaiting: options.maxWaitingChecks }), options, logger, now: () => clock().getTime(), callerLimiter: limiters.caller },
            bus,
          );
        },
        inject: [AUTHENTICATORS, DATABASE, LOGGER, CLOCK, LIMITERS, REALTIME_BUS],
      },
      Gateway,
    ],
    exports: [REALTIME],
  })(WsModule);
  Global()(WsModule);
  return WsModule;
}

export const apiModule = { name: 'ws', module: defineWsModule() };

// Realtime: the WebSocket gateway `/ws` and the publish API of events (REALTIME). See README.md here.
import { Global, Module, type Type } from '@nestjs/common';
import {
  AMQP_URL,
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
import { ClusterBus, InProcessBus, type RealtimeBus } from './bus.ts';
import { defineGateway, HUB } from './gateway.ts';
import { RealtimeHub } from './hub.ts';
import { DatabasePagedLookup, PagedDelivery } from './paged.ts';
import { DEFAULT_OPTIONS, type RealtimeOptions } from './protocol.ts';
import { REALTIME, RealtimePublisher } from './publisher.ts';
import { RealtimeRelay, type RelayOptions } from './relay.ts';

export { REALTIME, type CommitHook, type EventScope, type Realtime } from './publisher.ts';

/** The in-process bus: the hub listens to it, the relay feeds it with what other processes send. */
export const REALTIME_BUS = Symbol('dozor.realtime.bus');
export const REALTIME_RELAY = Symbol('dozor.realtime.relay');
/** The bus of the publishers (REALTIME): this process at once, the other instances through the relay (ClusterBus). */
export const REALTIME_CLUSTER_BUS = Symbol('dozor.realtime.cluster-bus');

/**
 * Starts the relay with the application and stops it at shutdown (Nest calls the hooks of every provider instance). It stops in
 * onApplicationShutdown, which Nest runs after the HTTP server closed (dispose): a change committed by a request that drains during
 * the shutdown still reaches the other instances.
 */
export class RelayLifecycle {
  constructor(readonly relay: RealtimeRelay | null) {}
  onModuleInit(): void {
    this.relay?.start();
  }
  async onApplicationShutdown(): Promise<void> {
    await this.relay?.stop();
  }
}

/**
 * The relay of the process: `relay` as given, or by default AMQP_URL of the config (the AMQP_URL token of the foundation, checked by
 * config.ts, T-173); none of them: no relay (one API process).
 */
function relayOptions(relay: RelayOptions | null | undefined, amqpUrl: string | null): RelayOptions | null {
  if (relay !== undefined) return relay;
  return amqpUrl === null || amqpUrl === '' ? null : { url: amqpUrl };
}

/**
 * The module for a set of options. Global: every module may inject REALTIME without importing this one. Publishers write to the
 * cluster bus (this process and, with a relay, the other instances); the hub listens to the in-process bus, which the relay feeds.
 */
export function defineWsModule(options: RealtimeOptions = DEFAULT_OPTIONS, relay?: RelayOptions | null): Type<unknown> {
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
        provide: REALTIME_RELAY,
        // After a gap in the feed the connections of this process check their access again (hub.recheckAll).
        useFactory: (bus: RealtimeBus, logger: Logger, hub: RealtimeHub, amqpUrl: string | null) => {
          const settings = relayOptions(relay, amqpUrl);
          return new RelayLifecycle(settings === null ? null : new RealtimeRelay(settings, bus, logger, { onResume: () => hub.recheckAll() }));
        },
        inject: [REALTIME_BUS, LOGGER, HUB, AMQP_URL],
      },
      {
        // Without a relay (one API process) it is the in-process bus alone.
        provide: REALTIME_CLUSTER_BUS,
        useFactory: (bus: RealtimeBus, lifecycle: RelayLifecycle, logger: Logger): RealtimeBus =>
          new ClusterBus(bus, lifecycle.relay, (error) => logger.error('ws.relay_send_failed', error)),
        inject: [REALTIME_BUS, REALTIME_RELAY, LOGGER],
      },
      {
        provide: REALTIME,
        useFactory: (bus: RealtimeBus, logger: Logger) => new RealtimePublisher(bus, (error) => logger.error('ws.after_commit_failed', error)),
        inject: [REALTIME_CLUSTER_BUS, LOGGER],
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
          const now = (): number => clock().getTime();
          return new RealtimeHub(
            {
              access: new DatabaseAccess(authenticators, database, { maxInFlight: options.maxChecksInFlight, maxWaiting: options.maxWaitingChecks }),
              options,
              logger,
              now,
              callerLimiter: limiters.caller,
              // T-478: the paged person gets the events of their incident outside their environments (paged.ts).
              paged: new PagedDelivery(new DatabasePagedLookup(database), logger, now),
            },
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

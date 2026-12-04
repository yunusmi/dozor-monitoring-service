// The Nest gateway of `/ws` on the ws adapter (@nestjs/platform-ws). It has no @SubscribeMessage handlers on purpose: the global
// guard, pipeline and error filter of the foundation are made for HTTP routes, and the client protocol is `{type, ...}`, not the
// `{event, data}` of the adapter. Every connection is handed to the hub, which runs the protocol (connection.ts). The adapter
// (WsAdapter) is installed by the foundation in createApi.
import type { IncomingMessage } from 'node:http';
import { Inject, type OnModuleDestroy, type Type } from '@nestjs/common';
import { HttpAdapterHost } from '@nestjs/core';
import { type OnGatewayConnection, WebSocketGateway } from '@nestjs/websockets';
import { addressKey, CLOCK, type Clock, LIMITERS, type RequestLimiters } from '../../app/index.ts';
import { authRequestOfUpgrade } from './access.ts';
import { trustOf, upgradeAddress } from './address.ts';
import type { WsClient } from './connection.ts';
import type { RealtimeHub } from './hub.ts';
import { CLOSE, type RealtimeOptions } from './protocol.ts';

export const HUB = Symbol('dozor.realtime.hub');

const header = (value: string | string[] | undefined): string | undefined => (typeof value === 'string' ? value : undefined);

/** A gateway class for these options (the path and the frame limit are decorator metadata, so each set of options gets its class). */
export function defineGateway(options: RealtimeOptions): Type<unknown> {
  class RealtimeGateway implements OnGatewayConnection, OnModuleDestroy {
    constructor(
      @Inject(HUB) private readonly hub: RealtimeHub,
      @Inject(LIMITERS) private readonly limiters: RequestLimiters,
      @Inject(CLOCK) private readonly clock: Clock,
      @Inject(HttpAdapterHost) private readonly adapterHost: HttpAdapterHost,
    ) {}

    handleConnection(client: WsClient, request: IncomingMessage): void {
      // The address limit of HTTP (Express middleware does not see upgrades): one connection is one request of the address, and the
      // address is the one of HTTP: behind TRUSTED_PROXIES the forwarded client, else the socket's (address.ts).
      const trust = trustOf(this.adapterHost.httpAdapter.getInstance());
      if (this.limiters.address.hit(addressKey(upgradeAddress(request, trust)), this.clock().getTime()) !== null) {
        client.close(CLOSE.tryLater);
        return;
      }
      this.hub.accept(client, {
        auth: authRequestOfUpgrade(request),
        origin: header(request.headers.origin),
        host: header(request.headers.host),
      });
    }

    onModuleDestroy(): void {
      this.hub.stop();
    }
  }
  // ws closes a client that sends a bigger frame (1009) before anything parses it.
  WebSocketGateway({ path: options.path, maxPayload: options.maxFrameBytes })(RealtimeGateway);
  return RealtimeGateway;
}

// The wire protocol of `/ws` as the web client (apps/web/src/app/api/socket.ts) speaks it. See README.md here.
//
//  1. Handshake: a plain WebSocket upgrade of `GET /ws` on the origin of the panel. The browser sends the session cookie with it,
//     a native app an `Authorization: Bearer` header. Nothing else is read from the request (no query, no subprotocol).
//  2. The client sends `{type:'subscribe', org_id, env_ids}` (contracts/ws SubscribeMessage) after open, and `unsubscribe` to leave.
//     There is no answer: events of the company follow. A refusal is a close with one of the codes below.
//  3. The server sends only events of contracts/ws WsServerEvent, one JSON object per text frame.
//  4. Heartbeat: protocol pings of the server; browsers answer them without any code. A client that does not answer is dropped.
//  5. Reconnect and resume: there is no resume. Every open is a fresh subscription, and the client refetches what it shows
//     (socket.ts `onResync`), so nothing is replayed and no cursor is kept.

/**
 * Close codes of the server. The web client stops and re-probes the session on 1008, 4401 and 4403; it reconnects with backoff on the
 * rest. Nothing before a valid credential tells a signed-in visitor from an anonymous one: both get 4401.
 */
export const CLOSE = {
  /** The server shuts down (the adapter closes every client). */
  goingAway: 1001,
  /** A message that is not a valid client message, too many messages. */
  policy: 1008,
  /** A frame above the limit (sent by ws itself). */
  tooBig: 1009,
  /** The server failed while it checked the access (the database is down): try again. */
  internal: 1011,
  /** Too many connections, a too slow reader, the address limit, too many access checks waiting: try again later. */
  tryLater: 1013,
  /** No valid session or token on the upgrade (a cookie from a foreign origin counts as none), or it ended while connected. */
  unauthenticated: 4401,
  /** Not a member of the company named in `subscribe` (or no longer one). Also for a company that does not exist. */
  forbidden: 4403,
  /** No `subscribe` within the time limit after open. */
  subscribeTimeout: 4408,
} as const;

export interface FixedWindow {
  readonly limit: number;
  readonly windowMs: number;
}

export interface RealtimeOptions {
  /** The path of the gateway on the HTTP server of the API. The web client assumes `/ws` (apps/web/src/app/assumptions.ts). */
  readonly path: string;
  /** Largest frame a client may send; ws closes with 1009 above it. A subscribe with 100 environments is about 4 KiB. */
  readonly maxFrameBytes: number;
  /** Messages a client may send per window; one more closes with 1008. A browser sends one subscribe per connection. */
  readonly messageLimit: FixedWindow;
  /** Messages waiting while the access of an earlier one is checked; one more closes with 1008. */
  readonly maxQueuedMessages: number;
  /** A connection without any subscription after this long is closed (4408). */
  readonly subscribeTimeoutMs: number;
  /** Protocol ping interval; a client that did not answer the previous ping is terminated. */
  readonly pingIntervalMs: number;
  /** The session and the membership of every connection are checked again this often (also at once on `accessChanged`). */
  readonly recheckIntervalMs: number;
  /** Bytes queued for a client above which it is a slow reader: closed with 1013, it reconnects and refetches. */
  readonly highWaterBytes: number;
  /** A slow reader that has not closed after this long is terminated. */
  readonly slowCloseGraceMs: number;
  readonly maxConnections: number;
  readonly maxConnectionsPerUser: number;
  readonly maxOrgsPerConnection: number;
  /**
   * Access checks (authentication, membership reads) in flight at once in this process; the rest wait in order. Each one holds a
   * connection of the app database pool (`poolMax` of @dozor/database, at most 200) for a few milliseconds: keep it at a quarter of the
   * pool or less, so HTTP requests always find connections while a company-wide recheck runs.
   */
  readonly maxChecksInFlight: number;
  /** Checks waiting for a slot; one more closes its connection with 1013. Waiters of closed connections are dropped first. */
  readonly maxWaitingChecks: number;
  /** A company-wide `accessChanged` rechecks each connection after a random delay of 0..this, not all at once. */
  readonly broadcastSpreadMs: number;
  /**
   * Origins allowed to use a cookie session (a browser always sends Origin on an upgrade). `same-host`: the Origin is exactly
   * `https://<Host header>` (`http://` only for a loopback host: local stands and tests), i.e. the panel is served by the same host as
   * /ws. A list: exact origins (configurable list: owner question Q-75). A bearer token needs no Origin (native apps).
   */
  readonly allowedOrigins: 'same-host' | readonly string[];
}

export const DEFAULT_OPTIONS: RealtimeOptions = {
  path: '/ws',
  maxFrameBytes: 16 * 1024,
  messageLimit: { limit: 20, windowMs: 60_000 },
  maxQueuedMessages: 4,
  subscribeTimeoutMs: 30_000,
  pingIntervalMs: 30_000,
  recheckIntervalMs: 120_000,
  highWaterBytes: 256 * 1024,
  slowCloseGraceMs: 5_000,
  maxConnections: 10_000,
  maxConnectionsPerUser: 20,
  maxOrgsPerConnection: 10,
  maxChecksInFlight: 8,
  maxWaitingChecks: 2_000,
  broadcastSpreadMs: 10_000,
  allowedOrigins: 'same-host',
};

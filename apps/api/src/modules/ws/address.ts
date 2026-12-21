// The client address of a WebSocket upgrade, by the same rule as HTTP. Upgrades do not pass Express, so `request.ip` does not exist
// for them; the rule is the one of Express (proxy-addr): start at the socket's address and walk the X-Forwarded-For chain from the
// right while the address is a trusted proxy (TRUSTED_PROXIES, the `trust proxy` setting of the app). The first address that is not a
// trusted proxy is the client. With no trusted proxy the header is never read, so a client cannot choose its own bucket.
import type { IncomingMessage } from 'node:http';

/** The compiled `trust proxy` of Express: is the address at `index` of the chain (0 = the socket) a trusted proxy. */
export type TrustProxy = (address: string, index: number) => boolean;

/** At most this many forwarded addresses are looked at (a longer header is a client's attempt; the rest is ignored). */
const MAX_CHAIN = 32;

export function upgradeAddress(request: Pick<IncomingMessage, 'headers' | 'socket'>, trust: TrustProxy | undefined): string | undefined {
  const remote = request.socket.remoteAddress;
  if (trust === undefined || remote === undefined) return remote;
  const header = request.headers['x-forwarded-for'];
  const forwarded = (typeof header === 'string' ? header : '')
    .split(',')
    .map((part) => part.trim())
    .filter((part) => part !== '')
    .slice(-MAX_CHAIN)
    .reverse();
  const chain = [remote, ...forwarded];
  for (let index = 0; index < chain.length - 1; index += 1) {
    if (!trust(chain[index] ?? '', index)) return chain[index];
  }
  return chain[chain.length - 1];
}

/**
 * The `trust proxy` function of an Express application (`app.get('trust proxy fn')`), when it is there. An Express application is a
 * function (the request handler), so a function instance is read as well as an object.
 */
export function trustOf(instance: unknown): TrustProxy | undefined {
  if ((typeof instance !== 'object' && typeof instance !== 'function') || instance === null) return undefined;
  const get: unknown = Reflect.get(instance, 'get');
  if (typeof get !== 'function') return undefined;
  const fn: unknown = get.call(instance, 'trust proxy fn');
  return typeof fn === 'function' ? (fn as TrustProxy) : undefined;
}

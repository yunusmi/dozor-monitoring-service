import { type Socket, connect } from 'node:net';
import { AbortedError } from './clock.ts';
import { NetworkError } from './errors.ts';
import { parseIp } from './ip.ts';

export interface DialTarget {
  // always an address that has passed the policy, never a name
  readonly address: string;
  readonly family: 4 | 6;
  readonly port: number;
  readonly signal: AbortSignal;
}

export interface Dialer {
  readonly dial: (target: DialTarget) => Promise<Socket>;
}

// The checkers read socket errors through their own listeners when they wait for something.
// This one only keeps a reset between two such moments from ending the process.
export function guardSocket<S extends Socket>(socket: S): S {
  socket.on('error', () => undefined);
  return socket;
}

export const nodeDialer: Dialer = {
  dial: ({ address, family, port, signal }) =>
    new Promise<Socket>((resolve, reject) => {
      if (signal.aborted) {
        reject(new AbortedError());
        return;
      }
      const socket = guardSocket(
        connect({
          host: address,
          port,
          family,
          autoSelectFamily: false,
          // an address needs no resolution; if it ever does, the connection is not to the checked address
          lookup: (_name, _options, callback) => callback(Object.assign(new Error('second resolution'), { code: 'ERR_SECOND_RESOLUTION' }), '', 0),
        }),
      );
      const done = (): void => {
        signal.removeEventListener('abort', onAbort);
        socket.removeListener('error', fail);
        socket.removeListener('connect', onConnect);
      };
      const fail = (error: Error): void => {
        done();
        socket.destroy();
        reject(error);
      };
      const onAbort = (): void => fail(new AbortedError());
      const onConnect = (): void => {
        const peer = parseIp(socket.remoteAddress ?? '');
        if (peer === null || peer.value !== parseIp(address)?.value) {
          fail(new NetworkError('ERR_UNEXPECTED_PEER'));
          return;
        }
        done();
        socket.setNoDelay(true);
        resolve(socket);
      };
      signal.addEventListener('abort', onAbort, { once: true });
      socket.on('error', fail);
      socket.on('connect', onConnect);
    }),
};

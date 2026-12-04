// Entry of a check thread for the tests of the pool: the same protocol as child.ts, with runs that misbehave on purpose.
import { setTimeout as sleep } from 'node:timers/promises';
import { serveThread } from '../protocol.ts';

export type Behaviour =
  | { readonly kind: 'echo'; readonly value: unknown; readonly delayMs?: number }
  | { readonly kind: 'throw' }
  | { readonly kind: 'uncaught' }
  | { readonly kind: 'exit' }
  | { readonly kind: 'hang' }
  | { readonly kind: 'hog' }
  | { readonly kind: 'env' };

const hoard: unknown[] = [];

serveThread(async (task) => {
  const behaviour = task as Behaviour;
  switch (behaviour.kind) {
    case 'echo':
      if (behaviour.delayMs !== undefined) await sleep(behaviour.delayMs);
      return behaviour.value;
    case 'throw':
      throw new Error('the handler failed');
    case 'uncaught':
      // a throw in a callback nobody awaits: the end of a process, were it not a thread
      setTimeout(() => {
        throw new Error('uncaught in the thread');
      }, 0);
      return new Promise<never>(() => undefined);
    case 'exit':
      process.exit(7);
      break;
    case 'hang':
      // never yields: only terminate() ends it
      for (;;) hoard.length = 0;
    case 'hog':
      for (;;) hoard.push(new Array<number>(100_000).fill(1));
    case 'env':
      return Object.keys(process.env).length;
  }
  return null;
});

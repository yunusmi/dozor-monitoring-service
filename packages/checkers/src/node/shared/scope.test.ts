import { describe, expect, it } from 'vitest';
import { Scope, inScope } from './scope.ts';
import { clientSockets } from './testing/server.ts';

const options = (signal?: AbortSignal) => {
  const asked: string[] = [];
  const approve = (target: { readonly host: string }): Promise<string> => {
    asked.push(target.host);
    return Promise.resolve('127.0.0.1');
  };
  return { asked, value: { timeoutMs: 1000, approve, ...(signal === undefined ? {} : { signal }) } };
};

describe('a run that is over', () => {
  it('does not ask for an address and opens nothing: after the abort, after the end, and for an attempt given up', async () => {
    const { asked, value } = options();
    const ended = new Scope(value);
    await ended.close();
    const aborted = options(AbortSignal.abort());
    const live = options();
    const open = new Scope(live.value);
    const { sockets } = await clientSockets(async () => {
      await expect(ended.connect({ host: 'a', port: 1 }, null)).rejects.toThrow('aborted');
      await expect(new Scope(aborted.value).connect({ host: 'b', port: 1 }, null)).rejects.toThrow('aborted');
      await expect(open.connect({ host: 'c', port: 1 }, null, AbortSignal.abort())).rejects.toThrow('aborted');
    });
    await open.close();
    expect([asked, aborted.asked, live.asked, sockets]).toEqual([[], [], [], []]);
  });
  it('turn lets the deadline come, and ends what would go on for ever', async () => {
    let turns = 0;
    const work = inScope({ ...options().value, timeoutMs: 50 }, async (scope) => {
      for (;;) {
        turns += 1;
        await scope.turn();
      }
    });
    await expect(work).rejects.toThrow('timeout');
    const before = turns;
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(turns).toBe(before);
    expect(turns).toBeGreaterThan(1);
  });
});

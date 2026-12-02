// Test code only, not a part of the normal suite. All seeded cases of the three checkers:
//   node --experimental-strip-types src/node/testing/long-fuzz.ts [seed ...]      (from packages/checkers, default seeds 1 2 3)
// Exit code 1 when a child cannot be started, dies, is too slow or leaves anything behind: it never passes silently.
import { LIMITS, childReport, runChild } from '../shared/testing/child.ts';

const CHILDREN = ['./hostile-child.ts', '../../k8s/testing/hostile-child.ts', '../../kafka/testing/hostile-child.ts'];
const seeds = process.argv.length > 2 ? process.argv.slice(2) : ['1', '2', '3'];
let failed = 0;
for (const seed of seeds) {
  for (const child of CHILDREN) {
    let problem: string;
    try {
      if (!/^\d+$/.test(seed)) throw new Error('a seed is a number');
      const r = childReport(await runChild(new URL(child, import.meta.url), 600_000, { SEED: seed, LONG: '1' }));
      const bad = r.notes.length > 0 || r.openSockets !== 0 || r.timers !== 0 || r.blockedMs >= LIMITS.blockedMs || r.grownMiB >= LIMITS.grownMiB || r.cases < 100;
      problem = bad ? 'FAILED' : 'ok';
      process.stdout.write(`${problem} ${child} seed ${seed}: ${JSON.stringify(r)}\n`);
    } catch (error) {
      problem = 'FAILED';
      process.stdout.write(`FAILED ${child} seed ${seed}: ${String(error)}\n`);
    }
    if (problem !== 'ok') failed += 1;
  }
}
process.stdout.write(`${failed} of ${seeds.length * CHILDREN.length} failed\n`);
process.exitCode = failed === 0 ? 0 : 1;

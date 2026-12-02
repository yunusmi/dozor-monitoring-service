// Every state in which a condition is not known or empty, against every value of the rules that concern it. What a state
// means is written here a second time, so a state that falls through to "no data" or to ok is seen.
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { NodeRules } from './node.ts';
import { runNode } from './node.ts';
import type { Outcome } from './shared/result.ts';
import { OUTCOMES, STRICT, vary } from './shared/testing/rules.ts';
import type { TestServer } from './shared/testing/server.ts';
import { http, listen, loopback, onRequest } from './shared/testing/server.ts';
import type { ScrapeValues } from './testing/scrape.ts';
import { NODE_SAMPLE, scrape } from './testing/scrape.ts';

const T0 = 1_700_000_000_000;
const strict: NodeRules = { ignoredFsTypes: ['tmpfs'], cpuIdleModes: ['idle'], maxSampleAgeMs: 600_000, cpuStepBackS: 0, withoutPreviousSample: 'no_data', outcomes: STRICT };
const ALL_RULES: readonly NodeRules[] = vary<NodeRules>(
  strict,
  [
    ...vary(STRICT, [{}, { partlyUnreachable: 'no_data' }], [{}, { overLimit: 'no_data' }]),
    ...vary(OUTCOMES, [{}, { partlyUnreachable: 'fail' }], [{}, { overLimit: 'fail' }]),
  ].map((outcomes) => ({ outcomes })),
  [{}, { withoutPreviousSample: 'skip_cpu' }],
);

let server: TestServer;
let body = '';
beforeAll(async () => {
  server = await listen((socket) => onRequest(socket, () => socket.end(http(200, body))));
});
afterAll(() => server.close());
const check = (text: string, previous: unknown, nowMs: number, rules: NodeRules) => {
  body = text;
  return runNode({ ...NODE_SAMPLE, url: `http://node.test:${server.port}/metrics` }, { timeoutMs: 5000, approve: loopback().approve, ca: null, nowMs, previous, rules });
};

// ---- what a state means ----
type Meaning = (rules: NodeRules) => Outcome;
const ok: Meaning = () => 'ok';
const fail: Meaning = () => 'fail';
const never: Meaning = () => 'no_data';
const missing: Meaning = (r) => r.outcomes.partlyUnreachable;
const overLimit: Meaning = (r) => r.outcomes.overLimit;
const firstRun: Meaning = (r) => (r.withoutPreviousSample === 'skip_cpu' ? 'ok' : 'no_data');

interface Case {
  readonly text: string;
  /** null: there is no previous run. */
  readonly before?: string | null;
  readonly afterMs?: number;
}
const good: ScrapeValues = { cpu: [['110', '990']] };
const page = (values: ScrapeValues = {}): string => scrape({ ...good, ...values });
const without = (metric: string): string => page().replace(new RegExp(`^${metric}.*\n`, 'gm'), '');
const error = 'node_filesystem_device_error{device="/dev/sdb1",fstype="ext4",mountpoint="/data"} 1\n';
const line = /^node_filesystem_size_bytes.*\n/m.exec(page())?.[0] ?? '';

const STATES: readonly (readonly [string, Case, Meaning])[] = [
  ['healthy', { text: page() }, ok],
  ['nothing but the boot time', { text: 'node_boot_time_seconds 1.7e+09\n' }, missing],
  // disk
  ['no file system', { text: page({ disks: [] }) }, missing],
  ['only file systems that are left out', { text: page({ disks: [['/run', '100', '50', 'tmpfs']] }) }, missing],
  ['only file systems without a size', { text: page({ disks: [['/proc', '0', '0']] }) }, missing],
  ['no sizes', { text: without('node_filesystem_size_bytes') }, missing],
  ['no free space', { text: without('node_filesystem_avail_bytes') }, missing],
  ['a size that is not a number', { text: page({ disks: [['/', '100', '50'], ['/x', 'NaN', '1']] }) }, missing],
  ['more free than there is', { text: page({ disks: [['/', '100', '101']] }) }, missing],
  ['a file system twice', { text: page() + line }, missing],
  ['a file system that could not be read', { text: page() + error }, never],
  ['a file system that could not be read, next to one that is not measured', { text: page({ disks: [['/', '100', '50'], ['/x', 'NaN', '1']] }) + error }, missing],
  ['a full disk, next to one that could not be read', { text: page({ disks: [['/', '100', '0']] }) + error }, fail],
  ['a disk at the warning, next to one that is not measured', { text: page({ disks: [['/', '100', '20'], ['/x', 'NaN', '1']] }) }, fail],
  // memory
  ['no memory', { text: page({ memory: null }) }, missing],
  ['no total', { text: without('node_memory_MemTotal_bytes') }, missing],
  ['no available memory', { text: without('node_memory_MemAvailable_bytes') }, missing],
  ['memory that is not a number', { text: page({ memory: ['1000', 'NaN'] }) }, missing],
  ['a total of zero', { text: page({ memory: ['0', '0'] }) }, missing],
  ['full memory, next to a disk that is not measured', { text: page({ memory: ['100', '0'], disks: [['/', 'NaN', '1']] }) }, fail],
  // CPU
  ['no counters', { text: without('node_cpu_seconds_total') }, missing],
  ['a counter that is not a number', { text: page({ cpu: [['NaN', '990']] }) }, missing],
  ['no idle counter', { text: page().replaceAll('mode="idle"', 'mode="system"'), before: scrape().replaceAll('mode="idle"', 'mode="system"') }, missing],
  ['counters that stand still', { text: scrape(), before: scrape() }, missing],
  ['too many counters', { text: page({ cpu: Array.from({ length: 4097 }, () => ['1', '1'] as const) }) }, overLimit],
  ['a busy CPU', { text: page({ cpu: [['200', '900']] }) }, fail],
  ['the first run', { text: page(), before: null }, firstRun],
  ['the first run, without counters', { text: without('node_cpu_seconds_total'), before: null }, missing],
  ['a counter that went back', { text: page({ cpu: [['99', '990']] }) }, never],
  ['a host that started again', { text: page({ boot: '1.8e+09' }) }, never],
  ['another set of cores', { text: page({ cpu: [['110', '990'], ['1', '1']] }) }, never],
  ['a previous run that is too old', { text: page(), afterMs: 600_001 }, never],
  ['a clock that went back', { text: page(), afterMs: -1 }, never],
];

describe('every state against every value of the rules', () => {
  const ask = async ({ text, before, afterMs }: Case, rules: NodeRules) => {
    const first = before === null ? null : (await check(before ?? scrape(), null, T0, rules)).state;
    return check(text, first, T0 + (afterMs ?? 30_000), rules);
  };
  it.each(STATES)('%s', async (_name, value, meaning) => {
    for (const rules of ALL_RULES) {
      const result = await ask(value, rules);
      expect([result.outcome, rules, result.conditions]).toEqual([meaning(rules), rules, result.conditions]);
    }
  });
  it('with every rule on fail only a complete correct answer is ok, and only what never alerts is no data', async () => {
    const seen: Record<Outcome, string[]> = { ok: [], no_data: [], fail: [] };
    for (const [name, value] of STATES) seen[(await ask(value, strict)).outcome].push(name);
    expect(seen.ok).toEqual(['healthy']);
    expect(seen.no_data).toEqual([
      'a file system that could not be read',
      'the first run',
      'a counter that went back',
      'a host that started again',
      'another set of cores',
      'a previous run that is too old',
      'a clock that went back',
    ]);
  });
});

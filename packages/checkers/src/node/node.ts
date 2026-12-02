// Check of a server through node-exporter: disk, memory and CPU (DATA_MODEL `node`, G2).
import { CONFIGS } from '@dozor/contracts/checks';
import { beginsLikeScrape, parseExposition } from './exposition.ts';
import type { NodeState } from './measure.ts';
import { METRICS, cpuSample, cpuUsage, judgeCpu, measureDisk, measureMemory, readState } from './measure.ts';
import { parseConfig, problemOf, secretValue } from './shared/config.ts';
import { CheckFailure } from './shared/failure.ts';
import { httpGet } from './shared/http.ts';
import type { CheckRun, Condition, OutcomeRules } from './shared/result.ts';
import { failedRun, finishedRun, intOption, isRecord, oneOf, readOutcomes, unknownLevel } from './shared/result.ts';
import type { RunOptions } from './shared/scope.ts';
import { assertCa, inScope } from './shared/scope.ts';

export const MAX_BODY_BYTES = 8 * 1024 * 1024;
const MAX_STATE_AGE_MS = 24 * 60 * 60 * 1000;
/** Of the step back of a counter; more than that is a restart whatever the caller says. */
const MAX_STEP_BACK_S = 10;

function secondsOption(field: string, value: unknown, max: number): number {
  if (typeof value !== 'number' || !(value >= 0 && value <= max)) throw new CheckFailure('options_invalid', { field });
  return value;
}

const Config = CONFIGS.node('res');

/** Nothing here has a default: what the documents do not say is stated by the caller. */
export interface NodeRules {
  /** File systems that are not partitions (tmpfs, overlay, squashfs ...); the documents only say "every partition". */
  readonly ignoredFsTypes: readonly string[];
  /** CPU modes that count as not busy: `['idle']`, or also `iowait` and `steal`. */
  readonly cpuIdleModes: readonly string[];
  /** A previous sample older than this is not used for CPU. Less than the interval of the check: the CPU is no data for ever. */
  readonly maxSampleAgeMs: number;
  /** How far a counter of idle or iowait may step back and still count as standing still, seconds; 0: not at all. */
  readonly cpuStepBackS: number;
  /**
   * The first run has nothing to compare the CPU with: no_data, or the run is judged without the CPU (Q-59). `skip_cpu` holds
   * for every run without a state: a caller that loses the state each time never judges the CPU, and the check is green.
   */
  readonly withoutPreviousSample: 'no_data' | 'skip_cpu';
  readonly outcomes: OutcomeRules;
}

export interface NodeOptions extends RunOptions {
  /** Value of the secret the config names in `ca` (PEM, for an https url); null when it names none: the built-in roots. */
  readonly ca: string | null;
  readonly nowMs: number;
  /** `state` of the previous run, null for the first one. Without it CPU is no_data. */
  readonly previous: unknown;
  readonly rules: NodeRules;
}

interface Parsed {
  readonly config: ReturnType<typeof readConfig>;
  readonly url: URL;
}

const readConfig = (raw: unknown) => parseConfig(Config, raw);

function parse(raw: unknown): Parsed {
  const config = readConfig(raw);
  const url = new URL(config.url);
  if (url.port === '0') throw new CheckFailure('config_invalid', { field: 'url' });
  // "More or equal 0 %" is always true. The contract allows it.
  for (const field of ['disk', 'mem', 'cpu'] as const) {
    if (config[field][0] === 0) throw new CheckFailure('config_invalid', { field });
  }
  return { config, url };
}

/** What `runNode` would refuse in this config: to be asked when a check is saved, so that no saved check can never run. */
export const nodeConfigProblem = (raw: unknown): CheckFailure | null => problemOf(() => parse(raw));

function stringSet(field: string, value: unknown): ReadonlySet<string> {
  if (!Array.isArray(value) || value.length > 200) throw new CheckFailure('options_invalid', { field });
  const items = value as readonly unknown[];
  const strings = items.filter((v): v is string => typeof v === 'string');
  if (strings.length !== items.length) throw new CheckFailure('options_invalid', { field });
  return new Set(strings);
}

export async function runNode(rawConfig: unknown, options: NodeOptions): Promise<CheckRun<NodeState>> {
  const startedAt = performance.now();
  let outcomes: OutcomeRules | null = null;
  try {
    const rules: unknown = options.rules;
    if (!isRecord(rules)) throw new CheckFailure('options_invalid', { field: 'rules' });
    const rulesOf = readOutcomes(rules.outcomes);
    outcomes = rulesOf;
    const ignoredFsTypes = stringSet('ignoredFsTypes', rules.ignoredFsTypes);
    const idleModes = stringSet('cpuIdleModes', rules.cpuIdleModes);
    if (idleModes.size === 0) throw new CheckFailure('options_invalid', { field: 'cpuIdleModes' });
    const maxSampleAgeMs = intOption('maxSampleAgeMs', rules.maxSampleAgeMs, 1, MAX_STATE_AGE_MS);
    const toleranceS = secondsOption('cpuStepBackS', rules.cpuStepBackS, MAX_STEP_BACK_S);
    const withoutPrevious = oneOf('withoutPreviousSample', rules.withoutPreviousSample, ['no_data', 'skip_cpu']);
    const nowMs = intOption('nowMs', options.nowMs, 0, Number.MAX_SAFE_INTEGER);
    const { config, url } = parse(rawConfig);
    const ca = secretValue('ca', config.ca !== undefined, options.ca);
    assertCa(ca);

    const answer = await inScope(options, (scope) =>
      httpGet(scope, {
        url,
        tls: { ca },
        headers: { accept: 'text/plain;version=0.0.4' },
        maxBodyBytes: MAX_BODY_BYTES,
        begins: beginsLikeScrape,
      }),
    );
    if (answer.status === 401) throw new CheckFailure('auth_failed');
    if (answer.status === 403) throw new CheckFailure('forbidden');
    if (answer.status !== 200) throw new CheckFailure('http_status', { status: answer.status });

    const scrape = parseExposition(answer.body, METRICS);
    // Metrics of something else on this port: the node-exporter is gone, that is not missing data.
    if (scrape.size === 0) throw new CheckFailure('bad_response', { what: 'not_node_exporter' });
    const current = cpuSample(scrape, config.url, nowMs);
    const disk = measureDisk(scrape, config.disk, ignoredFsTypes);
    const memory = measureMemory(scrape, config.mem);
    const usage = cpuUsage(readState(options.previous), current, { levels: config.cpu, idleModes, maxSampleAgeMs, toleranceS });
    const cpu = judgeCpu(usage, config.cpu, rulesOf);
    const skipped = withoutPrevious === 'skip_cpu' && 'reason' in usage && usage.reason === 'no_previous_sample';
    // What is missing in the page has a rule too.
    const settled = (c: Condition): Condition => (c.level === 'no_data' ? { ...c, level: unknownLevel(c.reason ?? '', rulesOf) } : c);
    return finishedRun(
      [settled(disk.condition), settled(memory.condition), ...(skipped ? [] : [cpu.condition])],
      { disk: disk.payload, memory: memory.payload, cpu: cpu.payload },
      startedAt,
      typeof current === 'string' ? null : current.state,
    );
  } catch (error) {
    return failedRun(error, startedAt, outcomes);
  }
}

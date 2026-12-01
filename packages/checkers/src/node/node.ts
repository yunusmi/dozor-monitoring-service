// Check of a server through node-exporter: disk, memory and CPU (DATA_MODEL `node`, G2).
import { CONFIGS } from '@dozor/contracts/checks';
import { parseExposition } from './exposition.ts';
import type { NodeState } from './measure.ts';
import { METRICS, cpuState, measureCpu, measureDisk, measureMemory, readState } from './measure.ts';
import { parseConfig, problemOf } from './shared/config.ts';
import { CheckFailure } from './shared/failure.ts';
import { httpGet } from './shared/http.ts';
import type { CheckRun, DeniedOutcome } from './shared/result.ts';
import { failedRun, finishedRun, intOption, isRecord, oneOf } from './shared/result.ts';
import type { RunOptions } from './shared/scope.ts';
import { assertCa, inScope } from './shared/scope.ts';

export const MAX_BODY_BYTES = 8 * 1024 * 1024;
const MAX_STATE_AGE_MS = 24 * 60 * 60 * 1000;

const Config = CONFIGS.node('res');

/** Nothing here has a default: what the documents do not say is stated by the caller. */
export interface NodeRules {
  /** File systems that are not partitions (tmpfs, overlay, squashfs ...); the documents only say "every partition". */
  readonly ignoredFsTypes: readonly string[];
  /** CPU modes that count as not busy: `['idle']`, or also `iowait` and `steal`. */
  readonly cpuIdleModes: readonly string[];
  /** A previous sample older than this is not used for CPU. */
  readonly maxSampleAgeMs: number;
  /** Q-59: the exporter answers 401 or 403. */
  readonly onDenied: DeniedOutcome;
}

export interface NodeOptions extends RunOptions {
  /** Trusted CA for an https url (PEM); null: the built-in roots. The contract has no key for it. */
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
  let onDenied: DeniedOutcome = 'fail';
  try {
    const rules: unknown = options.rules;
    if (!isRecord(rules)) throw new CheckFailure('options_invalid', { field: 'rules' });
    onDenied = oneOf('onDenied', rules.onDenied, ['fail', 'no_data']);
    const ignoredFsTypes = stringSet('ignoredFsTypes', rules.ignoredFsTypes);
    const idleModes = stringSet('cpuIdleModes', rules.cpuIdleModes);
    if (idleModes.size === 0) throw new CheckFailure('options_invalid', { field: 'cpuIdleModes' });
    const maxSampleAgeMs = intOption('maxSampleAgeMs', rules.maxSampleAgeMs, 1, MAX_STATE_AGE_MS);
    const nowMs = intOption('nowMs', options.nowMs, 0, Number.MAX_SAFE_INTEGER);
    const { config, url } = parse(rawConfig);
    assertCa(options.ca);

    const answer = await inScope(options, (scope) =>
      httpGet(scope, {
        url,
        tls: { ca: options.ca },
        headers: { accept: 'text/plain;version=0.0.4' },
        maxBodyBytes: MAX_BODY_BYTES,
      }),
    );
    if (answer.status === 401) throw new CheckFailure('auth_failed');
    if (answer.status === 403) throw new CheckFailure('forbidden');
    if (answer.status !== 200) throw new CheckFailure('http_status', { status: answer.status });

    const scrape = parseExposition(answer.body, METRICS);
    const current = cpuState(scrape, config.url, nowMs);
    const disk = measureDisk(scrape, config.disk, ignoredFsTypes);
    const memory = measureMemory(scrape, config.mem);
    const cpu = measureCpu(readState(options.previous), current, { levels: config.cpu, idleModes, maxSampleAgeMs });
    return finishedRun(
      [disk.condition, memory.condition, cpu.condition],
      { disk: disk.payload, memory: memory.payload, cpu: cpu.payload },
      startedAt,
      current,
    );
  } catch (error) {
    return failedRun(error, startedAt, onDenied);
  }
}

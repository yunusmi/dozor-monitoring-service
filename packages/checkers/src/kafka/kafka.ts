// Check of a Kafka cluster (DATA_MODEL `kafka`, K1).
import { CONFIGS } from '@dozor/contracts/checks';
import { parseConfig, problemOf, secretValue } from '../node/shared/config.ts';
import { CheckFailure } from '../node/shared/failure.ts';
import type { CheckRun, OutcomeRules, UnknownOutcome } from '../node/shared/result.ts';
import { failedRun, finishedRun, isRecord, oneOf, readOutcomes, unknownOutcome } from '../node/shared/result.ts';
import type { RunOptions, Scope, Target } from '../node/shared/scope.ts';
import { assertCa, inScope } from '../node/shared/scope.ts';
import type { ClusterSettings } from './cluster.ts';
import { Cluster } from './cluster.ts';
import type { InspectRules } from './inspect.ts';
import { inspect } from './inspect.ts';
import type { KafkaReader } from './reader.ts';
import { readCredentials } from './sasl.ts';

const Config = CONFIGS.kafka('res');

/**
 * Nothing here has a default: what the documents do not say, or say differently, is stated by the caller (Q-59). The number
 * of brokers (`min_brokers`) and the second level of the lag (`crit_lag`) are keys of the config.
 */
export interface KafkaRules extends Omit<InspectRules, 'minBrokers'> {
  /**
   * Lag exactly at the threshold. `fails`: BUSINESS_LOGIC 3, "more or equal" (the document comes first); `passes`: K1,
   * "lag of the group more than".
   */
  readonly atThreshold: 'fails' | 'passes';
  /** Partitions with fewer replicas in sync than they should have: K1 does not list them. */
  readonly underReplicated: 'fail' | 'warning' | 'report';
  readonly expiredOffsets: 'count' | 'clamp';
  readonly missingOffset: 'no_data' | 'earliest';
  readonly groupsWithoutOffsets: UnknownOutcome | 'ignore';
  /** SASL PLAIN sends the password as it is: also when the config has `tls: false`. */
  readonly allowPlainWithoutTls: boolean;
  /** SCRAM hides the password, but whoever listens can try passwords against what was sent. */
  readonly allowScramWithoutTls: boolean;
}

export interface KafkaOptions extends RunOptions {
  /** Value of the `login` secret the config names in `auth` (`username:password`); null when it names none. */
  readonly auth: string | null;
  /** Value of the secret the config names in `ca` (PEM); null when it names none: then the built-in roots. */
  readonly ca: string | null;
  readonly rules: KafkaRules;
}

/** How a cluster is read; the tests put another reader here, and another client library could. */
export type OpenReader = (scope: Scope, settings: ClusterSettings) => KafkaReader;
const openCluster: OpenReader = (scope, settings) => new Cluster(scope, settings);

function target(broker: string): Target {
  const colon = broker.lastIndexOf(':');
  return { host: broker.slice(0, colon).replace(/^\[|\]$/g, ''), port: Number(broker.slice(colon + 1)) };
}

type ConfigRules = Pick<KafkaRules, 'atThreshold'>;

const readAtThreshold = (value: unknown): KafkaRules['atThreshold'] => oneOf('atThreshold', value, ['fails', 'passes']);

function readConfig(raw: unknown, rules: ConfigRules) {
  const config = parseConfig(Config, raw);
  // "Fails at a lag of 0" is always true. The contract allows the number, the rules allow the choice.
  if (readAtThreshold(rules.atThreshold) === 'fails' && config.max_lag === 0) throw new CheckFailure('config_invalid', { field: 'max_lag' });
  return config;
}

/** The answers the run would give, to be asked when a check or a secret is saved. */
export const kafkaConfigProblem = (raw: unknown, rules: ConfigRules): CheckFailure | null => problemOf(() => readConfig(raw, rules));
/** `value`: of the `login` secret. */
export const kafkaCredentialsProblem = (value: unknown): CheckFailure | null => problemOf(() => readCredentials(value));

function readRules(raw: unknown): KafkaRules {
  if (!isRecord(raw)) throw new CheckFailure('options_invalid', { field: 'rules' });
  const flag = (field: string, value: unknown): boolean => {
    if (typeof value !== 'boolean') throw new CheckFailure('options_invalid', { field });
    return value;
  };
  return {
    atThreshold: readAtThreshold(raw.atThreshold),
    underReplicated: oneOf('underReplicated', raw.underReplicated, ['fail', 'warning', 'report']),
    expiredOffsets: oneOf('expiredOffsets', raw.expiredOffsets, ['count', 'clamp']),
    missingOffset: oneOf('missingOffset', raw.missingOffset, ['no_data', 'earliest']),
    groupsWithoutOffsets: oneOf('groupsWithoutOffsets', raw.groupsWithoutOffsets, ['fail', 'no_data', 'ignore']),
    noGroups: unknownOutcome('noGroups', raw.noGroups),
    allowPlainWithoutTls: flag('allowPlainWithoutTls', raw.allowPlainWithoutTls),
    allowScramWithoutTls: flag('allowScramWithoutTls', raw.allowScramWithoutTls),
    outcomes: readOutcomes(raw.outcomes),
  };
}

export async function runKafka(rawConfig: unknown, options: KafkaOptions, open: OpenReader = openCluster): Promise<CheckRun> {
  const startedAt = performance.now();
  let outcomes: OutcomeRules | null = null;
  try {
    const rules = readRules(options.rules);
    outcomes = rules.outcomes;
    const config = readConfig(rawConfig, rules);
    const ca = secretValue('ca', config.ca !== undefined, options.ca);
    assertCa(ca);
    const tls = config.tls ? { ca } : null;
    const auth = secretValue('auth', config.auth !== undefined, options.auth);
    let sasl: ClusterSettings['sasl'] = null;
    // The contract has `sasl` and `auth` together.
    if (config.sasl !== undefined && auth !== null) {
      sasl = { mechanism: config.sasl, credentials: readCredentials(auth) };
      const allowed = config.sasl === 'plain' ? rules.allowPlainWithoutTls : rules.allowScramWithoutTls;
      if (tls === null && !allowed) throw new CheckFailure('plaintext_refused', { field: 'sasl' });
    }
    const bootstrap = [...new Set(config.brokers)].map(target);
    const secrets = sasl === null ? [] : [sasl.credentials.password];
    const { conditions, payload } = await inScope(options, (scope) =>
      inspect(open(scope, { bootstrap, tls, sasl, outcomes: rules.outcomes }), scope, {
        groups: config.groups,
        threshold: { maxLag: config.max_lag, criticalLag: config.crit_lag ?? null, atThreshold: rules.atThreshold },
        rules: { ...rules, minBrokers: config.min_brokers },
        secrets,
      }),
    );
    return finishedRun(conditions, payload, startedAt, null);
  } catch (error) {
    return failedRun(error, startedAt, outcomes);
  }
}

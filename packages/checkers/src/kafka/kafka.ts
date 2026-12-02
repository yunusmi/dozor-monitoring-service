// Check of a Kafka cluster (DATA_MODEL `kafka`, K1).
import { CONFIGS } from '@dozor/contracts/checks';
import { parseConfig, problemOf } from '../node/shared/config.ts';
import { CheckFailure } from '../node/shared/failure.ts';
import type { CheckRun, OutcomeRules, UnknownOutcome } from '../node/shared/result.ts';
import { failedRun, finishedRun, intOption, isRecord, oneOf, readOutcomes, unknownOutcome } from '../node/shared/result.ts';
import type { RunOptions, Scope, Target, TlsSettings } from '../node/shared/scope.ts';
import { assertCa, inScope } from '../node/shared/scope.ts';
import type { ClusterSettings } from './cluster.ts';
import { Cluster } from './cluster.ts';
import type { InspectRules } from './inspect.ts';
import { inspect } from './inspect.ts';
import type { KafkaReader } from './reader.ts';
import type { Credentials } from './sasl.ts';
import { readCredentials } from './sasl.ts';

const Config = CONFIGS.kafka('res');

/** Nothing here has a default: what the documents do not say, or say differently, is stated by the caller (Q-59). */
export interface KafkaRules extends InspectRules {
  /** K1 "brokers available less than". The contract has no key for it. */
  readonly minBrokers: number;
  /**
   * Lag exactly at the threshold. `fails`: BUSINESS_LOGIC 3, "more or equal" (the document comes first); `passes`: K1,
   * "lag of the group more than".
   */
  readonly atThreshold: 'fails' | 'passes';
  /** Second level of G2 (50 000); null: one level with the severity of the check. The contract has no key for it. */
  readonly criticalLag: number | null;
  /** Partitions with fewer replicas in sync than they should have: K1 does not list them. */
  readonly underReplicated: 'fail' | 'warning' | 'report';
  readonly expiredOffsets: 'count' | 'clamp';
  readonly missingOffset: 'no_data' | 'earliest';
  readonly groupsWithoutOffsets: UnknownOutcome | 'ignore';
  /** The contract allows `auth` without `sasl` and does not say what it means. */
  readonly authWithoutSasl: 'refuse' | 'ignore';
  /** SASL PLAIN sends the password as it is. */
  readonly allowPlainWithoutTls: boolean;
  /** SCRAM hides the password, but whoever listens can try passwords against what was sent. */
  readonly allowScramWithoutTls: boolean;
}

export interface KafkaOptions extends RunOptions {
  /** The contract has no keys for TLS. null: plain TCP. */
  readonly tls: TlsSettings | null;
  /** Value of the secret of `auth`; its text format is not decided, so the caller splits it. null: no `sasl`. */
  readonly credentials: Credentials | null;
  readonly rules: KafkaRules;
}

/** How a cluster is read; the tests put another reader here, and another client library could. */
export type OpenReader = (scope: Scope, settings: ClusterSettings) => KafkaReader;
const openCluster: OpenReader = (scope, settings) => new Cluster(scope, settings);

function target(broker: string): Target {
  const colon = broker.lastIndexOf(':');
  return { host: broker.slice(0, colon).replace(/^\[|\]$/g, ''), port: Number(broker.slice(colon + 1)) };
}

type ConfigRules = Pick<KafkaRules, 'authWithoutSasl' | 'atThreshold' | 'criticalLag'>;

const readCriticalLag = (value: unknown): number | null => (value === null ? null : intOption('criticalLag', value, 0, Number.MAX_SAFE_INTEGER - 1));
const readAtThreshold = (value: unknown): KafkaRules['atThreshold'] => oneOf('atThreshold', value, ['fails', 'passes']);
const readAuthWithoutSasl = (value: unknown): KafkaRules['authWithoutSasl'] => oneOf('authWithoutSasl', value, ['refuse', 'ignore']);

function readConfig(raw: unknown, rules: ConfigRules) {
  const config = parseConfig(Config, raw);
  if (config.sasl !== undefined && config.auth === undefined) throw new CheckFailure('config_invalid', { field: 'auth' });
  if (config.sasl === undefined && config.auth !== undefined && readAuthWithoutSasl(rules.authWithoutSasl) === 'refuse') {
    throw new CheckFailure('config_invalid', { field: 'sasl' });
  }
  // "Fails at a lag of 0" is always true. The contract allows the number, the rules allow the choice.
  if (readAtThreshold(rules.atThreshold) === 'fails' && config.max_lag === 0) throw new CheckFailure('config_invalid', { field: 'max_lag' });
  // The first level could never be reached.
  const criticalLag = readCriticalLag(rules.criticalLag);
  if (criticalLag !== null && criticalLag < config.max_lag) throw new CheckFailure('options_invalid', { field: 'criticalLag' });
  return config;
}

/** The answers the run would give, to be asked when a check or a secret is saved. */
export const kafkaConfigProblem = (raw: unknown, rules: ConfigRules): CheckFailure | null => problemOf(() => readConfig(raw, rules));
export const kafkaCredentialsProblem = (raw: unknown): CheckFailure | null => problemOf(() => readCredentials(raw));

function readRules(raw: unknown): KafkaRules {
  if (!isRecord(raw)) throw new CheckFailure('options_invalid', { field: 'rules' });
  const flag = (field: string, value: unknown): boolean => {
    if (typeof value !== 'boolean') throw new CheckFailure('options_invalid', { field });
    return value;
  };
  return {
    minBrokers: intOption('minBrokers', raw.minBrokers, 0, 1000),
    atThreshold: readAtThreshold(raw.atThreshold),
    criticalLag: readCriticalLag(raw.criticalLag),
    underReplicated: oneOf('underReplicated', raw.underReplicated, ['fail', 'warning', 'report']),
    expiredOffsets: oneOf('expiredOffsets', raw.expiredOffsets, ['count', 'clamp']),
    missingOffset: oneOf('missingOffset', raw.missingOffset, ['no_data', 'earliest']),
    groupsWithoutOffsets: oneOf('groupsWithoutOffsets', raw.groupsWithoutOffsets, ['fail', 'no_data', 'ignore']),
    authWithoutSasl: readAuthWithoutSasl(raw.authWithoutSasl),
    noGroups: unknownOutcome('noGroups', raw.noGroups),
    allowPlainWithoutTls: flag('allowPlainWithoutTls', raw.allowPlainWithoutTls),
    allowScramWithoutTls: flag('allowScramWithoutTls', raw.allowScramWithoutTls),
    outcomes: readOutcomes(raw.outcomes),
  };
}

function readTls(raw: unknown): TlsSettings | null {
  if (raw === null) return null;
  if (!isRecord(raw)) throw new CheckFailure('options_invalid', { field: 'tls' });
  const { ca } = raw;
  if (ca !== null && typeof ca !== 'string') throw new CheckFailure('options_invalid', { field: 'ca' });
  assertCa(ca);
  return { ca };
}

export async function runKafka(rawConfig: unknown, options: KafkaOptions, open: OpenReader = openCluster): Promise<CheckRun> {
  const startedAt = performance.now();
  let outcomes: OutcomeRules | null = null;
  try {
    const rules = readRules(options.rules);
    outcomes = rules.outcomes;
    const tls = readTls(options.tls);
    const config = readConfig(rawConfig, rules);
    let sasl: ClusterSettings['sasl'] = null;
    if (config.sasl !== undefined) {
      sasl = { mechanism: config.sasl, credentials: readCredentials(options.credentials) };
      const allowed = config.sasl === 'plain' ? rules.allowPlainWithoutTls : rules.allowScramWithoutTls;
      if (tls === null && !allowed) throw new CheckFailure('plaintext_refused', { field: 'sasl' });
    }
    const bootstrap = [...new Set(config.brokers)].map(target);
    const secrets = sasl === null ? [] : [sasl.credentials.password];
    const { conditions, payload } = await inScope(options, (scope) =>
      inspect(open(scope, { bootstrap, tls, sasl, outcomes: rules.outcomes }), scope, {
        groups: config.groups,
        threshold: { maxLag: config.max_lag, criticalLag: rules.criticalLag, atThreshold: rules.atThreshold },
        rules,
        secrets,
      }),
    );
    return finishedRun(conditions, payload, startedAt, null);
  } catch (error) {
    return failedRun(error, startedAt, outcomes);
  }
}

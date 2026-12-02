// KafkaReader over own connections. Every broker address, also one the cluster advertises, goes through the address
// approval of the scope; a failed broker is not asked again in this run.
import { Hostname, Port } from '@dozor/contracts/common';
import { CheckFailure, toFailure } from '../node/shared/failure.ts';
import type { OutcomeRules } from '../node/shared/result.ts';
import { graver } from '../node/shared/result.ts';
import type { Scope, Target, TlsSettings } from '../node/shared/scope.ts';
import { KafkaConnection } from './connection.ts';
import type { GroupListing, KafkaReader } from './reader.ts';
import type { Credentials, Mechanism } from './sasl.ts';
import { SaltedPasswords, authenticate, mechanismName } from './sasl.ts';
import type { Call, CommittedTopic, Metadata, OffsetRequest, OffsetTopic, TopicMetadata } from './wire.ts';
import { API, Budget, apiVersions, listGroups, listOffsets, metadata, offsetFetch, saslAuthenticate, saslHandshake } from './wire.ts';

export interface ClusterSettings {
  readonly bootstrap: readonly Target[];
  readonly tls: TlsSettings | null;
  readonly sasl: { readonly mechanism: Mechanism; readonly credentials: Credentials } | null;
  /** Which of several failures of the configured brokers is the answer. */
  readonly outcomes: OutcomeRules;
}

export const MAX_BROKERS = 100;
const ERROR_UNSUPPORTED_MECHANISM = 33;
const ERROR_UNSUPPORTED_VERSION = 35;
const ERROR_SASL_FAILED = 58;
/** Attempts that share the time before the last one: the first broker must not use all of it. */
const MAX_SLICES = 4;

export class Cluster implements KafkaReader {
  private readonly scope: Scope;
  private readonly settings: ClusterSettings;
  private readonly salted: SaltedPasswords;
  /** One for all connections of the run. */
  private readonly budget = new Budget();
  private last: Promise<void> = Promise.resolve();
  private readonly addresses = new Map<number, Target>();
  private readonly brokers = new Map<number, Promise<KafkaConnection>>();
  private first: KafkaConnection | null = null;

  constructor(scope: Scope, settings: ClusterSettings) {
    this.scope = scope;
    this.settings = settings;
    this.salted = new SaltedPasswords(() => scope.ended);
  }

  async cluster(): Promise<Metadata> {
    const value = await this.ask(await this.bootstrap(), metadata, null);
    if (value.brokers.length > MAX_BROKERS) throw new CheckFailure('too_large', { what: 'brokers' });
    for (const { nodeId, host, port } of value.brokers) {
      if (this.addresses.has(nodeId)) throw new CheckFailure('bad_response', { what: 'brokers' });
      this.addresses.set(nodeId, { host, port });
    }
    return value;
  }

  async topics(names: readonly string[]): Promise<readonly TopicMetadata[]> {
    return (await this.ask(await this.bootstrap(), metadata, names)).topics;
  }

  async groupsOf(broker: number): Promise<{ readonly error: number; readonly groups: readonly GroupListing[] }> {
    return this.ask(await this.broker(broker), listGroups, null);
  }

  async committed(broker: number, groupId: string): Promise<{ readonly error: number; readonly topics: readonly CommittedTopic[] }> {
    return this.ask(await this.broker(broker), offsetFetch, groupId);
  }

  async offsets(broker: number, request: OffsetRequest): Promise<readonly OffsetTopic[]> {
    return this.ask(await this.broker(broker), listOffsets, request);
  }

  /** One after another: eight large answers at once would otherwise be read in one go. */
  private readonly turn = (): Promise<void> => {
    const next = this.last.then(() => this.scope.turn());
    this.last = next.catch(() => undefined);
    return next;
  };

  /** Half of what is left: a silent broker leaves time for what can be learned from the others. */
  private limit(): number {
    return Math.max(1, Math.floor(this.scope.remainingMs() / 2));
  }

  private async ask<Q, A>(connection: KafkaConnection, call: Call<Q, A>, request: Q): Promise<A> {
    try {
      return await this.scope.within(this.limit(), connection.call(call, request));
    } catch (error) {
      const failure = toFailure(error);
      // A late answer must not be taken for the answer to the next request.
      if (failure.code === 'timeout') connection.fail(failure);
      throw failure;
    }
  }

  private async bootstrap(): Promise<KafkaConnection> {
    if (this.first !== null) return this.first;
    const { bootstrap } = this.settings;
    let answer: CheckFailure | null = null;
    for (const [i, target] of bootstrap.entries()) {
      const left = bootstrap.length - i;
      const ms = Math.max(1, Math.floor(this.scope.remainingMs() / Math.min(left, MAX_SLICES)));
      try {
        this.first = await this.open(target, ms);
        return this.first;
      } catch (error) {
        const failure = toFailure(error);
        // Wrong credentials are wrong everywhere; offering them to every broker could lock the account.
        if (failure.code === 'auth_failed') throw failure;
        answer = answer === null ? failure : graver(answer, failure, this.settings.outcomes);
      }
    }
    throw answer ?? new CheckFailure('config_invalid', { field: 'brokers' });
  }

  private broker(nodeId: number): Promise<KafkaConnection> {
    let connection = this.brokers.get(nodeId);
    if (connection === undefined) {
      connection = this.openBroker(nodeId);
      this.brokers.set(nodeId, connection);
    }
    return connection;
  }

  private async openBroker(nodeId: number): Promise<KafkaConnection> {
    const target = this.addresses.get(nodeId);
    if (target === undefined) throw new CheckFailure('bad_response', { what: 'broker' });
    // The address is a text of the target: only a host name or an address and a port may reach the approval.
    if (!Hostname.safeParse(target.host).success || !Port.safeParse(target.port).success) throw new CheckFailure('address_unavailable');
    return this.open(target, this.limit());
  }

  private async open(target: Target, ms: number): Promise<KafkaConnection> {
    const given = new AbortController();
    try {
      return await this.scope.within(
        ms,
        (async () => {
          const connection = new KafkaConnection(await this.scope.connect(target, this.settings.tls, given.signal), this.budget, this.turn);
          await this.handshake(connection);
          return connection;
        })(),
      );
    } catch (error) {
      given.abort();
      throw toFailure(error);
    }
  }

  private async handshake(connection: KafkaConnection): Promise<void> {
    const { error, apis } = await connection.call(apiVersions, null);
    // Only the two codes that say so are a matter of versions and mechanisms; anything else is a broker that does not work.
    if (error !== 0) throw new CheckFailure(error === ERROR_UNSUPPORTED_VERSION ? 'unsupported' : 'bad_response', { what: 'api_versions' });
    if (apis.length === 0) throw new CheckFailure('bad_response', { what: 'api_versions' });
    const { sasl } = this.settings;
    for (const api of Object.values(API)) {
      const isSasl = api.key === API.saslHandshake.key || api.key === API.saslAuthenticate.key;
      if (isSasl && sasl === null) continue;
      if (!apis.some((a) => a.key === api.key && a.min <= api.version && api.version <= a.max)) {
        throw new CheckFailure('unsupported', { what: 'api', api: api.key });
      }
    }
    if (sasl === null) return;
    const chosen = await connection.call(saslHandshake, mechanismName(sasl.mechanism));
    if (chosen.error !== 0) throw new CheckFailure(chosen.error === ERROR_UNSUPPORTED_MECHANISM ? 'unsupported' : 'bad_response', { what: 'sasl' });
    await authenticate(sasl.mechanism, sasl.credentials, this.salted, async (message) => {
      const answer = await connection.call(saslAuthenticate, message);
      if (answer.error === ERROR_SASL_FAILED) throw new CheckFailure('auth_failed');
      if (answer.error !== 0) throw new CheckFailure('bad_response', { what: 'sasl', error: answer.error });
      return answer.bytes;
    });
  }
}

// KafkaReader over own connections. Every broker address, also one the cluster advertises, goes through the address
// approval of the scope; a failed broker is not asked again in this run.
import { Hostname, Port } from '@dozor/contracts/common';
import { CheckFailure, toFailure } from '../node/shared/failure.ts';
import type { Scope, Target, TlsSettings } from '../node/shared/scope.ts';
import { KafkaConnection } from './connection.ts';
import type { GroupListing, GroupState, KafkaReader } from './reader.ts';
import type { Credentials, Mechanism } from './sasl.ts';
import { SaltedPasswords, authenticate, mechanismName } from './sasl.ts';
import type { Call, Committed, Metadata, Offset, OffsetRequest, TopicMetadata } from './wire.ts';
import { API, apiVersions, describeGroups, findCoordinator, listGroups, listOffsets, metadata, offsetFetch, saslAuthenticate, saslHandshake } from './wire.ts';

export interface ClusterSettings {
  readonly bootstrap: readonly Target[];
  readonly tls: TlsSettings | null;
  readonly sasl: { readonly mechanism: Mechanism; readonly credentials: Credentials } | null;
}

export const MAX_BROKERS = 100;
const ERROR_SASL_FAILED = 58;
const ERROR_GROUP_AUTHORIZATION = 30;
const ERROR_CLUSTER_AUTHORIZATION = 31;
/** Attempts that share the time before the last one: the first broker must not use all of it. */
const MAX_SLICES = 4;

export class Cluster implements KafkaReader {
  private readonly scope: Scope;
  private readonly settings: ClusterSettings;
  private readonly salted = new SaltedPasswords();
  private readonly addresses = new Map<number, Target>();
  private readonly brokers = new Map<number, Promise<KafkaConnection>>();
  private first: KafkaConnection | null = null;

  constructor(scope: Scope, settings: ClusterSettings) {
    this.scope = scope;
    this.settings = settings;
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

  async groupsOf(broker: number): Promise<readonly GroupListing[]> {
    const { error, groups } = await this.ask(await this.broker(broker), listGroups, null);
    if (error === ERROR_CLUSTER_AUTHORIZATION || error === ERROR_GROUP_AUTHORIZATION) throw new CheckFailure('forbidden');
    if (error !== 0) throw new CheckFailure('bad_response', { what: 'groups', error });
    return groups;
  }

  async coordinatorOf(groupId: string): Promise<{ readonly error: number; readonly nodeId: number }> {
    return this.ask(await this.bootstrap(), findCoordinator, groupId);
  }

  async states(broker: number, groupIds: readonly string[]): Promise<readonly GroupState[]> {
    return (await this.ask(await this.broker(broker), describeGroups, groupIds)).groups;
  }

  async committed(broker: number, groupId: string): Promise<{ readonly error: number; readonly offsets: readonly Committed[] }> {
    return this.ask(await this.broker(broker), offsetFetch, groupId);
  }

  async offsets(broker: number, request: OffsetRequest): Promise<readonly Offset[]> {
    return this.ask(await this.broker(broker), listOffsets, request);
  }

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
    let last = new CheckFailure('config_invalid', { field: 'brokers' });
    for (const [i, target] of bootstrap.entries()) {
      const left = bootstrap.length - i;
      const ms = Math.max(1, Math.floor(this.scope.remainingMs() / Math.min(left, MAX_SLICES)));
      try {
        this.first = await this.open(target, ms);
        return this.first;
      } catch (error) {
        last = toFailure(error);
        // Wrong credentials are wrong everywhere; offering them to every broker could lock the account.
        if (last.code === 'auth_failed') break;
      }
    }
    throw last;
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
          const connection = new KafkaConnection(await this.scope.connect(target, this.settings.tls, given.signal));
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
    if (error !== 0) throw new CheckFailure('unsupported', { what: 'api_versions' });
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
    if (chosen.error !== 0) throw new CheckFailure('unsupported', { what: 'sasl' });
    await authenticate(sasl.mechanism, sasl.credentials, this.salted, async (message) => {
      const answer = await connection.call(saslAuthenticate, message);
      if (answer.error === ERROR_SASL_FAILED) throw new CheckFailure('auth_failed');
      if (answer.error !== 0) throw new CheckFailure('bad_response', { what: 'sasl', error: answer.error });
      return answer.bytes;
    });
  }
}

// The own interface of the check: everything it may ask a Kafka cluster. It only reads; nothing in it can create or delete
// topics, produce, commit offsets or join a group. Another client library can be put behind it.
import type { Committed, Metadata, Offset, OffsetRequest, TopicMetadata } from './wire.ts';

export interface GroupListing {
  readonly groupId: string;
  readonly protocolType: string;
}

export interface GroupState {
  readonly groupId: string;
  readonly error: number;
  readonly state: string;
}

export interface KafkaReader {
  /** Brokers and all topics the account may see. */
  cluster(): Promise<Metadata>;
  /** Named topics; a topic that does not exist is never created. */
  topics(names: readonly string[]): Promise<readonly TopicMetadata[]>;
  /** Groups of which this broker is the coordinator. */
  groupsOf(broker: number): Promise<readonly GroupListing[]>;
  coordinatorOf(groupId: string): Promise<{ readonly error: number; readonly nodeId: number }>;
  states(broker: number, groupIds: readonly string[]): Promise<readonly GroupState[]>;
  committed(broker: number, groupId: string): Promise<{ readonly error: number; readonly offsets: readonly Committed[] }>;
  offsets(broker: number, request: OffsetRequest): Promise<readonly Offset[]>;
}

import { type InferAttributes, type InferCreationAttributes, Model, type Sequelize } from 'sequelize';
import type { SERVICE_TYPES } from '../core/values.ts';
import { requiredInteger, text, time, uuidPk } from './columns.ts';

// What agents found in their networks (T-252, migration 0003-96).

/** At most this many discovered services per agent: the protocol's discover.result has at most 1000 items, a trigger refuses more. */
export const MAX_AGENT_DISCOVERIES = 1000;

export function defineAgentDiscovery(sequelize: Sequelize) {
  /**
   * One service an agent found (`discover.result` item): kind, host (lower case) and port. The gateway replaces the whole list of an
   * agent in one transaction. `seenAt` is when the list was written (the same on every row of it); agents.discovered_at is when it was
   * last reported (an equal list reported again is not rewritten, only that time moves).
   */
  class AgentDiscovery extends Model<InferAttributes<AgentDiscovery>, InferCreationAttributes<AgentDiscovery>> {
    declare orgId: string;
    declare agentId: string;
    declare kind: (typeof SERVICE_TYPES)[number];
    declare host: string;
    declare port: number;
    declare seenAt: Date;
  }
  AgentDiscovery.init(
    {
      orgId: uuidPk('org_id'),
      agentId: uuidPk('agent_id'),
      kind: { ...text('kind'), primaryKey: true },
      host: { ...text('host'), primaryKey: true },
      port: { ...requiredInteger('port'), primaryKey: true },
      seenAt: time('seen_at'),
    },
    { sequelize, tableName: 'agent_discoveries' },
  );
  return AgentDiscovery;
}

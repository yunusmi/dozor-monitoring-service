import { type CreationOptional, DataTypes, type InferAttributes, type InferCreationAttributes, Model, type Sequelize } from 'sequelize';
import { bytes, filled, type Json, text, time, timeOrNull, uuid, uuidPk } from './columns.ts';
import type { IDEMPOTENCY_ACTORS } from './values.ts';

// `response_body` is null when the answer is not stored (tokens, sessions, backup codes) or while the call runs; `completedAt` tells which.

export function defineIdempotencyKey(sequelize: Sequelize) {
  class IdempotencyKey extends Model<InferAttributes<IdempotencyKey>, InferCreationAttributes<IdempotencyKey>> {
    declare orgId: string;
    declare actorType: (typeof IDEMPOTENCY_ACTORS)[number];
    declare actorId: string;
    /** SHA-256 of the key. */
    declare keyHash: Buffer;
    declare endpoint: string;
    declare requestHash: Buffer;
    declare responseStatus: CreationOptional<number | null>;
    declare responseBody: CreationOptional<Json>;
    declare createdAt: CreationOptional<Date>;
    declare completedAt: CreationOptional<Date | null>;
    declare expiresAt: Date;
  }
  IdempotencyKey.init(
    {
      orgId: uuidPk('org_id'),
      actorType: { ...text('actor_type'), primaryKey: true },
      actorId: uuidPk('actor_id'),
      keyHash: { ...bytes('key_hash'), primaryKey: true },
      endpoint: text('endpoint'),
      requestHash: bytes('request_hash'),
      responseStatus: { type: DataTypes.INTEGER, field: 'response_status', allowNull: true },
      responseBody: { type: DataTypes.JSONB, field: 'response_body', allowNull: true },
      createdAt: filled('created_at'),
      completedAt: timeOrNull('completed_at'),
      expiresAt: time('expires_at'),
    },
    { sequelize, tableName: 'idempotency_keys' },
  );
  return IdempotencyKey;
}

export function defineAccountIdempotencyKey(sequelize: Sequelize) {
  class AccountIdempotencyKey extends Model<InferAttributes<AccountIdempotencyKey>, InferCreationAttributes<AccountIdempotencyKey>> {
    declare userId: string;
    declare keyHash: Buffer;
    declare endpoint: string;
    declare requestHash: Buffer;
    declare responseStatus: CreationOptional<number | null>;
    declare responseBody: CreationOptional<Json>;
    declare createdAt: CreationOptional<Date>;
    declare completedAt: CreationOptional<Date | null>;
    declare expiresAt: Date;
  }
  AccountIdempotencyKey.init(
    {
      userId: { ...uuid('user_id'), primaryKey: true },
      keyHash: { ...bytes('key_hash'), primaryKey: true },
      endpoint: text('endpoint'),
      requestHash: bytes('request_hash'),
      responseStatus: { type: DataTypes.INTEGER, field: 'response_status', allowNull: true },
      responseBody: { type: DataTypes.JSONB, field: 'response_body', allowNull: true },
      createdAt: filled('created_at'),
      completedAt: timeOrNull('completed_at'),
      expiresAt: time('expires_at'),
    },
    { sequelize, tableName: 'account_idempotency_keys' },
  );
  return AccountIdempotencyKey;
}

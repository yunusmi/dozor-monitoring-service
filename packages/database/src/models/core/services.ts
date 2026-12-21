import { type CreationOptional, type InferAttributes, type InferCreationAttributes, Model, type Sequelize } from 'sequelize';
import {
  bytes,
  bytesOrNull,
  filled,
  flag,
  id,
  integer,
  json,
  type JsonObject,
  text,
  textOrNull,
  texts,
  timeOrNull,
  uuid,
  uuidOrNull,
  uuidPk,
  uuids,
  uuidsOrNull,
} from './columns.ts';
import type { ADDRESS_VIA, CHECK_KINDS, DEP_SOURCES, MANAGED_BY, SECRET_TYPES, SERVICE_TYPES, SEVERITIES } from './values.ts';

export function defineService(sequelize: Sequelize) {
  class Service extends Model<InferAttributes<Service>, InferCreationAttributes<Service>> {
    declare orgId: string;
    declare id: CreationOptional<string>;
    declare name: string;
    declare type: (typeof SERVICE_TYPES)[number];
    declare ownerTeam: CreationOptional<string | null>;
    declare managedBy: CreationOptional<(typeof MANAGED_BY)[number] | null>;
    declare createdAt: CreationOptional<Date>;
  }
  Service.init(
    {
      orgId: uuid('org_id'),
      id: id(),
      name: text('name'),
      type: text('type'),
      ownerTeam: textOrNull('owner_team'),
      managedBy: textOrNull('managed_by'),
      createdAt: filled('created_at'),
    },
    { sequelize, tableName: 'services' },
  );
  return Service;
}

export function defineServiceEnv(sequelize: Sequelize) {
  class ServiceEnv extends Model<InferAttributes<ServiceEnv>, InferCreationAttributes<ServiceEnv>> {
    declare orgId: string;
    declare serviceId: string;
    declare envId: string;
    declare baseUrl: CreationOptional<string | null>;
    /** `agent`: only checks through an agent use the address, so it may be http or an IP (Q-39). */
    declare addressVia: CreationOptional<(typeof ADDRESS_VIA)[number]>;
    declare enabled: CreationOptional<boolean>;
  }
  ServiceEnv.init(
    {
      orgId: uuidPk('org_id'),
      serviceId: uuidPk('service_id'),
      envId: uuidPk('env_id'),
      baseUrl: textOrNull('base_url'),
      addressVia: { ...text('address_via'), defaultValue: 'cloud' },
      enabled: flag('enabled', true),
    },
    { sequelize, tableName: 'service_envs' },
  );
  return ServiceEnv;
}

export function defineServiceDep(sequelize: Sequelize) {
  class ServiceDep extends Model<InferAttributes<ServiceDep>, InferCreationAttributes<ServiceDep>> {
    declare orgId: string;
    declare serviceId: string;
    declare dependsOnId: string;
    declare source: (typeof DEP_SOURCES)[number];
    /** null: found by traffic and not confirmed, does not count for the root cause (Q-39). */
    declare confirmedAt: CreationOptional<Date | null>;
    declare createdAt: CreationOptional<Date>;
  }
  ServiceDep.init(
    {
      orgId: uuidPk('org_id'),
      serviceId: uuidPk('service_id'),
      dependsOnId: uuidPk('depends_on_id'),
      source: text('source'),
      confirmedAt: timeOrNull('confirmed_at'),
      createdAt: filled('created_at'),
    },
    { sequelize, tableName: 'service_deps' },
  );
  return ServiceDep;
}

export function defineCheck(sequelize: Sequelize) {
  class Check extends Model<InferAttributes<Check>, InferCreationAttributes<Check>> {
    declare orgId: string;
    declare id: CreationOptional<string>;
    declare serviceId: string;
    declare kind: (typeof CHECK_KINDS)[number];
    /** Never holds the heartbeat token. */
    declare config: JsonObject;
    declare intervalS: CreationOptional<number>;
    declare timeoutMs: CreationOptional<number>;
    declare severity: CreationOptional<(typeof SEVERITIES)[number]>;
    declare runFrom: string[];
    /** null = all environments of the service. */
    declare envIds: CreationOptional<string[] | null>;
    declare flapN: CreationOptional<number>;
    declare flapM: CreationOptional<number>;
    declare minLocations: CreationOptional<number>;
    declare heartbeatTokenHash: CreationOptional<Buffer | null>;
    /** Envelope of @dozor/crypto, purpose `heartbeat-token`. */
    declare heartbeatTokenEnc: CreationOptional<Buffer | null>;
    /** T-353 (0004-13): why its cloud runs are paused (core CLOUD_PAUSE_REASONS), null while they run; never inserted. */
    declare cloudPausedReason: CreationOptional<'domain_revoked' | null>;
    /** Since when they are paused; set exactly with the reason. */
    declare cloudPausedAt: CreationOptional<Date | null>;
    declare createdAt: CreationOptional<Date>;
    declare updatedAt: CreationOptional<Date>;
  }
  Check.init(
    {
      orgId: uuid('org_id'),
      id: id(),
      serviceId: uuid('service_id'),
      kind: text('kind'),
      config: json('config'),
      intervalS: integer('interval_s', 30),
      timeoutMs: integer('timeout_ms', 5000),
      severity: { ...text('severity'), defaultValue: 'critical' },
      runFrom: texts('run_from'),
      envIds: uuidsOrNull('env_ids'),
      flapN: integer('flap_n', 2),
      flapM: integer('flap_m', 3),
      minLocations: integer('min_locations', 2),
      heartbeatTokenHash: bytesOrNull('heartbeat_token_hash'),
      heartbeatTokenEnc: bytesOrNull('heartbeat_token_enc'),
      cloudPausedReason: textOrNull('cloud_paused_reason'),
      cloudPausedAt: timeOrNull('cloud_paused_at'),
      createdAt: filled('created_at'),
      updatedAt: filled('updated_at'),
    },
    { sequelize, tableName: 'checks' },
  );
  return Check;
}

export function defineSecret(sequelize: Sequelize) {
  class Secret extends Model<InferAttributes<Secret>, InferCreationAttributes<Secret>> {
    declare orgId: string;
    declare id: CreationOptional<string>;
    declare name: string;
    declare type: (typeof SECRET_TYPES)[number];
    declare usedBy: CreationOptional<string[]>;
    declare createdAt: CreationOptional<Date>;
    declare updatedAt: CreationOptional<Date>;
  }
  Secret.init(
    {
      orgId: uuid('org_id'),
      id: id(),
      name: text('name'),
      type: text('type'),
      usedBy: { ...uuids('used_by'), defaultValue: [] },
      createdAt: filled('created_at'),
      updatedAt: filled('updated_at'),
    },
    { sequelize, tableName: 'secrets' },
  );
  return Secret;
}

export function defineSecretValue(sequelize: Sequelize) {
  class SecretValue extends Model<InferAttributes<SecretValue>, InferCreationAttributes<SecretValue>> {
    declare orgId: string;
    declare id: CreationOptional<string>;
    declare secretId: string;
    /** null = the value common to all environments. */
    declare envId: CreationOptional<string | null>;
    /** Envelope of @dozor/crypto, purpose `secret-value`. */
    declare valueEnc: Buffer;
    /**
     * The earliest end of validity of the certificates of a `ca_cert` value (migration 0003-03), written with the value. null: another
     * type, or a CA value saved before the column (the API fills it when a list meets it).
     */
    declare notAfter: CreationOptional<Date | null>;
    declare createdAt: CreationOptional<Date>;
    declare updatedAt: CreationOptional<Date>;
  }
  SecretValue.init(
    {
      orgId: uuid('org_id'),
      id: id(),
      secretId: uuid('secret_id'),
      envId: uuidOrNull('env_id'),
      valueEnc: bytes('value_enc'),
      notAfter: timeOrNull('not_after'),
      createdAt: filled('created_at'),
      updatedAt: filled('updated_at'),
    },
    { sequelize, tableName: 'secret_values' },
  );
  return SecretValue;
}

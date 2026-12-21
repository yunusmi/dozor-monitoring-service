import { type CreationOptional, type InferAttributes, type InferCreationAttributes, Model, type Sequelize } from 'sequelize';
import {
  bytes,
  bytesOrNull,
  decimal,
  filled,
  id,
  integer,
  json,
  type JsonObject,
  requiredInteger,
  text,
  textOrNull,
  timeOrNull,
  uuid,
  uuidOrNull,
  uuidPk,
  uuids,
} from './columns.ts';
import type { DEPLOY_SOURCES, STATUS_UPDATE_STATES, SUBSCRIBER_TYPES } from './values.ts';

export function defineStatusPage(sequelize: Sequelize) {
  /** Found before the company is known by its slug or its verified domain (`db.lookup('public', ...)`, read only). */
  class StatusPage extends Model<InferAttributes<StatusPage>, InferCreationAttributes<StatusPage>> {
    declare orgId: string;
    declare id: CreationOptional<string>;
    declare name: string;
    declare slug: string;
    declare customDomain: CreationOptional<string | null>;
    declare domainVerifiedAt: CreationOptional<Date | null>;
    declare options: JsonObject;
    declare createdAt: CreationOptional<Date>;
    declare updatedAt: CreationOptional<Date>;
  }
  StatusPage.init(
    {
      orgId: uuid('org_id'),
      id: id(),
      name: text('name'),
      slug: text('slug'),
      customDomain: textOrNull('custom_domain'),
      domainVerifiedAt: timeOrNull('domain_verified_at'),
      options: json('options'),
      createdAt: filled('created_at'),
      updatedAt: filled('updated_at'),
    },
    { sequelize, tableName: 'status_pages' },
  );
  return StatusPage;
}

export function defineStatusComponent(sequelize: Sequelize) {
  class StatusComponent extends Model<InferAttributes<StatusComponent>, InferCreationAttributes<StatusComponent>> {
    declare orgId: string;
    declare id: CreationOptional<string>;
    declare pageId: string;
    declare name: string;
    declare position: number;
    declare serviceIds: CreationOptional<string[]>;
  }
  StatusComponent.init(
    {
      orgId: uuid('org_id'),
      id: id(),
      pageId: uuid('page_id'),
      name: text('name'),
      position: requiredInteger('position'),
      serviceIds: { ...uuids('service_ids'), defaultValue: [] },
    },
    { sequelize, tableName: 'status_components' },
  );
  return StatusComponent;
}

export function defineStatusUpdate(sequelize: Sequelize) {
  /** Published history of a page; `at` is the time of the database. */
  class StatusUpdate extends Model<InferAttributes<StatusUpdate>, InferCreationAttributes<StatusUpdate>> {
    declare orgId: string;
    declare id: CreationOptional<string>;
    declare pageId: string;
    declare incidentId: CreationOptional<string | null>;
    declare state: (typeof STATUS_UPDATE_STATES)[number];
    declare message: string;
    declare at: CreationOptional<Date>;
  }
  StatusUpdate.init(
    {
      orgId: uuid('org_id'),
      id: id(),
      pageId: uuid('page_id'),
      incidentId: uuidOrNull('incident_id'),
      state: text('state'),
      message: text('message'),
      at: filled('at'),
    },
    { sequelize, tableName: 'status_updates' },
  );
  return StatusUpdate;
}

export function defineSubscriber(sequelize: Sequelize) {
  class Subscriber extends Model<InferAttributes<Subscriber>, InferCreationAttributes<Subscriber>> {
    declare orgId: string;
    declare id: CreationOptional<string>;
    declare pageId: string;
    declare type: (typeof SUBSCRIBER_TYPES)[number];
    declare value: string;
    declare componentIds: CreationOptional<string[]>;
    declare confirmedAt: CreationOptional<Date | null>;
    declare unsubscribedAt: CreationOptional<Date | null>;
    /** T-270: SHA-256 of the newest confirmation link (links.ts v2 of the API), with its issue time; both or neither. */
    declare confirmHash: CreationOptional<Buffer | null>;
    declare confirmIssuedAt: CreationOptional<Date | null>;
    declare createdAt: CreationOptional<Date>;
  }
  Subscriber.init(
    {
      orgId: uuid('org_id'),
      id: id(),
      pageId: uuid('page_id'),
      type: text('type'),
      value: text('value'),
      componentIds: { ...uuids('component_ids'), defaultValue: [] },
      confirmedAt: timeOrNull('confirmed_at'),
      unsubscribedAt: timeOrNull('unsubscribed_at'),
      confirmHash: bytesOrNull('confirm_hash'),
      confirmIssuedAt: timeOrNull('confirm_issued_at'),
      createdAt: filled('created_at'),
    },
    { sequelize, tableName: 'subscribers' },
  );
  return Subscriber;
}

/** T-270 (0004-12): the SHA-256 hash of an unsubscribe link of a subscriber, one row per key that made one; the app keeps the newest 8. */
export function defineUnsubscribeLink(sequelize: Sequelize) {
  class UnsubscribeLink extends Model<InferAttributes<UnsubscribeLink>, InferCreationAttributes<UnsubscribeLink>> {
    declare orgId: string;
    declare subscriberId: string;
    declare linkHash: Buffer;
    declare createdAt: CreationOptional<Date>;
  }
  UnsubscribeLink.init(
    { orgId: uuidPk('org_id'), subscriberId: uuidPk('subscriber_id'), linkHash: { ...bytes('link_hash'), primaryKey: true }, createdAt: filled('created_at') },
    { sequelize, tableName: 'unsubscribe_links' },
  );
  return UnsubscribeLink;
}

export function defineSlo(sequelize: Sequelize) {
  /** target is numeric(6,3): Sequelize reads it as a string ("99.950"). */
  class Slo extends Model<InferAttributes<Slo>, InferCreationAttributes<Slo>> {
    declare orgId: string;
    declare id: CreationOptional<string>;
    declare name: string;
    declare serviceIds: string[];
    declare sli: JsonObject;
    declare target: string;
    declare windowDays: CreationOptional<number>;
    declare createdAt: CreationOptional<Date>;
    declare updatedAt: CreationOptional<Date>;
  }
  Slo.init(
    {
      orgId: uuid('org_id'),
      id: id(),
      name: text('name'),
      serviceIds: uuids('service_ids'),
      sli: json('sli'),
      target: decimal('target'),
      windowDays: integer('window_days', 30),
      createdAt: filled('created_at'),
      updatedAt: filled('updated_at'),
    },
    { sequelize, tableName: 'slos' },
  );
  return Slo;
}

export function defineDeploy(sequelize: Sequelize) {
  /** deployed_by is what CI says, not an account; `at` is the time of the database. */
  class Deploy extends Model<InferAttributes<Deploy>, InferCreationAttributes<Deploy>> {
    declare orgId: string;
    declare id: CreationOptional<string>;
    declare envId: string;
    declare serviceId: string;
    declare version: string;
    declare deployedBy: string;
    declare source: (typeof DEPLOY_SOURCES)[number];
    declare at: CreationOptional<Date>;
  }
  Deploy.init(
    {
      orgId: uuid('org_id'),
      id: id(),
      envId: uuid('env_id'),
      serviceId: uuid('service_id'),
      version: text('version'),
      deployedBy: text('deployed_by'),
      source: text('source'),
      at: filled('at'),
    },
    { sequelize, tableName: 'deploys' },
  );
  return Deploy;
}

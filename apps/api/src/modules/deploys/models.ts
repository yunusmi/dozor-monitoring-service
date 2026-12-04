// The ops models of T-023 this module uses (deploys, incidents, incident_events). The foundation types the core area only
// (app/tokens.ts: "T-023 widens this to core plus ops in this one place"), so until that lands they are read by name and typed by
// the columns used here. A scope without them is a defect of the server (500), never a silent "no deploys".
// When T-023 and the widening of ApiModels are merged, use `tenant.models` directly and delete this file.
import type { TenantScope } from '@dozor/database/client';
import { type ApiModels, FoundationError, type WherePart } from '../../app/index.ts';

export type Tenant = TenantScope<ApiModels>;
export type Transaction = Tenant['transaction'];

export interface FindOptions {
  readonly where?: WherePart;
  readonly attributes?: string[];
  readonly order?: [string, 'ASC' | 'DESC'][];
  readonly limit?: number;
  readonly transaction: Transaction;
}

export interface DeployRecord {
  readonly id: string;
  readonly envId: string;
  readonly serviceId: string;
  readonly version: string;
  readonly deployedBy: string;
  readonly source: 'ci' | 'manual';
  /** The time of the database (`DEFAULT now()`): the client never sets it. */
  readonly at: Date;
}

export interface NewDeploy {
  readonly orgId: string;
  readonly envId: string;
  readonly serviceId: string;
  readonly version: string;
  readonly deployedBy: string;
  readonly source: 'ci' | 'manual';
}

export interface IncidentRecord {
  readonly id: string;
  readonly envId: string;
  /** Null for an incident that is not about a service (agent offline). */
  readonly rootServiceId: string | null;
  readonly startedAt: Date;
  /** Only when asked for (`attributes`): the number and the title shown in a list. */
  readonly number?: number;
  readonly title?: string;
}

export interface IncidentEventRecord {
  readonly id: string;
  readonly incidentId: string;
  readonly type: string;
  readonly data: unknown;
  /** Only when asked for (`attributes`): the time of the database. */
  readonly at?: Date;
}

export interface NewIncidentEvent {
  readonly orgId: string;
  readonly incidentId: string;
  readonly type: 'note';
  readonly actorId: null;
  readonly data: Readonly<Record<string, string>>;
}

interface Table<Row, New> {
  findAll(options: FindOptions): Promise<Row[]>;
  findOne(options: FindOptions): Promise<Row | null>;
  create(values: New, options: { readonly transaction: Transaction }): Promise<Row>;
}

export interface DeployModels {
  readonly Deploy: Table<DeployRecord, NewDeploy>;
  readonly Incident: Pick<Table<IncidentRecord, never>, 'findAll'>;
  readonly IncidentEvent: Table<IncidentEventRecord, NewIncidentEvent>;
}

const NAMES = ['Deploy', 'Incident', 'IncidentEvent'] as const;

/** The ops models of the scope; throws when the API was started without them. */
export function deployModels(tenant: Tenant): DeployModels {
  const models: unknown = tenant.models;
  for (const name of NAMES) {
    const model: unknown = typeof models === 'object' && models !== null ? Reflect.get(models, name) : undefined;
    const usable = (typeof model === 'function' || (typeof model === 'object' && model !== null)) && typeof Reflect.get(model, 'findAll') === 'function';
    if (!usable) throw new FoundationError(`the model ${name} of the ops area (T-023) is not loaded`);
  }
  return models as DeployModels;
}

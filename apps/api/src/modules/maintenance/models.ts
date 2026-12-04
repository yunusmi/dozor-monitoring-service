// The ops model of T-023 this module uses (maintenance_windows). The foundation types the core area only (app/tokens.ts: "T-023 widens
// this to core plus ops in this one place"), so until that lands it is read by name and typed by the columns used here. A scope without
// it is a defect of the server (500), never an empty list. When T-023 and the widening of ApiModels are merged, use `tenant.models`
// directly and delete this file.
import type { TenantScope } from '@dozor/database/client';
import { type ApiModels, FoundationError, type WherePart } from '../../app/index.ts';

export type Tenant = TenantScope<ApiModels>;
type Transaction = Tenant['transaction'];

export interface FindOptions {
  readonly where?: WherePart;
  readonly attributes?: string[];
  readonly order?: [string, 'ASC' | 'DESC'][];
  readonly limit?: number;
  readonly transaction: Transaction;
}

export interface WindowRecord {
  readonly id: string;
  readonly title: string;
  readonly startsAt: Date;
  readonly endsAt: Date;
  readonly serviceIds: string[];
  readonly message: string;
  readonly suppressAlerts: boolean;
  readonly repeat: string | null;
}

export interface NewWindow {
  readonly orgId: string;
  readonly title: string;
  readonly startsAt: Date;
  readonly endsAt: Date;
  readonly serviceIds: string[];
  readonly message: string;
  readonly suppressAlerts: boolean;
  readonly repeat: string | null;
}

export interface MaintenanceModels {
  readonly MaintenanceWindow: {
    findAll(options: FindOptions): Promise<WindowRecord[]>;
    create(values: NewWindow, options: { readonly transaction: Transaction }): Promise<WindowRecord>;
  };
}

/** The ops model of the scope; throws when the API was started without it. */
export function maintenanceModels(tenant: Tenant): MaintenanceModels {
  const models: unknown = tenant.models;
  const model: unknown = typeof models === 'object' && models !== null ? Reflect.get(models, 'MaintenanceWindow') : undefined;
  const usable = (typeof model === 'function' || (typeof model === 'object' && model !== null)) && typeof Reflect.get(model, 'findAll') === 'function';
  if (!usable) throw new FoundationError('the model MaintenanceWindow of the ops area (T-023) is not loaded');
  return models as MaintenanceModels;
}

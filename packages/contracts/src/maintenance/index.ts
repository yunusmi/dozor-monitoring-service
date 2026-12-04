import { z } from 'zod';
import { NONE, Page, Timestamp, USER, Uuid, defineEndpoint, isAfter, pageQueryShape, text } from '../common/index.ts';

export const MaintenanceWindow = z.object({
  id: Uuid,
  title: text(200, 1),
  starts_at: Timestamp,
  ends_at: Timestamp,
  service_ids: z.array(Uuid).max(1000),
  message: text(4000),
  suppress_alerts: z.boolean(),
  /** Repeat rule; its format is not fixed by the spec. */
  repeat: text(200, 1).nullable(),
});
export const CreateMaintenanceRequest = z
  .strictObject({
    title: text(200, 1),
    starts_at: Timestamp,
    ends_at: Timestamp,
    service_ids: z.array(Uuid).min(1).max(1000),
    message: text(4000),
    suppress_alerts: z.boolean(),
    repeat: text(200, 1).nullable().optional(),
  })
  .check(z.refine((w) => isAfter(w.starts_at, w.ends_at), { message: 'ends_at must be after starts_at', path: ['ends_at'] }));
export const ListMaintenanceQuery = z.strictObject({ ...pageQueryShape, from: Timestamp.optional(), to: Timestamp.optional() });

/** Maintenance windows */
export const maintenanceList = defineEndpoint({ ...NONE, id: 'maintenance.list', action: 'maintenance.view', method: 'GET', path: '/api/v1/maintenance', auth: USER, query: ListMaintenanceQuery, response: Page(MaintenanceWindow), summary: 'Maintenance windows' });

/** Plan a maintenance window */
export const maintenanceCreate = defineEndpoint({ ...NONE, id: 'maintenance.create', action: 'maintenance.manage', minRole: 'engineer', method: 'POST', path: '/api/v1/maintenance', auth: USER, body: CreateMaintenanceRequest, response: MaintenanceWindow, summary: 'Plan a maintenance window' });

export const endpoints = [maintenanceList, maintenanceCreate] as const;

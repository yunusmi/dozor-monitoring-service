// The operator side of Dozor (T-086, T-198; Q4 health, Q5 super-admin, BUSINESS_LOGIC 12): the routes of the operator API under
// /api/admin/v1 (controller.ts). The operator credential, the separate request target and the operator transaction are the foundation's
// (app/operator.ts, app/pipeline.ts); the windows and thresholds are the admin policy (policy.ts), given here once. Credentials are made,
// rotated and disabled only by the server command of cli/ (README.md), never through a route.
import { Module, type Type } from '@nestjs/common';
import type { ApiModuleDefinition } from '../../app/index.ts';
import { ADMIN_POLICY, AdminController } from './controller.ts';
import { type AdminPolicy, checkAdminPolicy, SHIPPED_ADMIN_POLICY } from './policy.ts';

/** The module with its policy; a policy off its bounds stops the start (RangeError). */
export function adminModule(policy: AdminPolicy): Type<unknown> {
  const checked = checkAdminPolicy(policy);
  @Module({ controllers: [AdminController], providers: [{ provide: ADMIN_POLICY, useValue: checked }] })
  class AdminModule {}
  return AdminModule;
}

export const apiModule: ApiModuleDefinition = { name: 'admin', module: adminModule(SHIPPED_ADMIN_POLICY) };

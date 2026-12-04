// Companies and their people (T-031): create, read and change a company, leave it; members, roles, environment scopes and teams;
// invites. API tokens, the audit log, usage and exports are the tokens and audit modules (T-150). See README.md here.
import { Module, type Provider } from '@nestjs/common';
import { InvitesController } from './invites.controller.ts';
import { ACCESS_CHANGES, NoAccessChanges } from './access-changes.ts';
import { INVITE_DELIVERY, UnconfiguredInviteDelivery } from './invite-delivery.ts';
import { MembersController } from './members.controller.ts';
import { OrgsController } from './orgs.controller.ts';

export const ORGS_CONTROLLERS = [OrgsController, MembersController, InvitesController];
// With the ws module (T-056): `{ provide: ACCESS_CHANGES, useExisting: REALTIME }` instead of NoAccessChanges (access-changes.ts).
export const ORGS_PROVIDERS: Provider[] = [
  { provide: INVITE_DELIVERY, useClass: UnconfiguredInviteDelivery },
  { provide: ACCESS_CHANGES, useClass: NoAccessChanges },
];

@Module({ controllers: ORGS_CONTROLLERS, providers: ORGS_PROVIDERS })
class OrgsModule {}

export const apiModule = { name: 'orgs', module: OrgsModule };

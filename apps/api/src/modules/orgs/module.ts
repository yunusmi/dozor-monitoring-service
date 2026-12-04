// Companies and their people (T-031): create, read and change a company, leave it; members, roles, environment scopes and teams;
// invites. API tokens, the audit log, usage and exports are the tokens and audit modules (T-150). See README.md here.
import { Module, type Provider } from '@nestjs/common';
import { InvitesController } from './invites.controller.ts';
import { INVITE_DELIVERY, UnconfiguredInviteDelivery } from './invite-delivery.ts';
import { MembersController } from './members.controller.ts';
import { OrgsController } from './orgs.controller.ts';

export const ORGS_CONTROLLERS = [OrgsController, MembersController, InvitesController];
export const ORGS_PROVIDERS: Provider[] = [{ provide: INVITE_DELIVERY, useClass: UnconfiguredInviteDelivery }];

@Module({ controllers: ORGS_CONTROLLERS, providers: ORGS_PROVIDERS })
class OrgsModule {}

export const apiModule = { name: 'orgs', module: OrgsModule };

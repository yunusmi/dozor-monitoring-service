// Companies and their people (T-031, T-158): create, read and change a company, leave it; members, roles, environment scopes and teams;
// invites (list, send, send again, revoke, accept). API tokens, the audit log, usage and exports are the tokens and audit modules (T-150).
// The services of sign-in (sessions, the password hasher, the SMTP settings) come from `authCore`, the same instances. See README.md here.
import { Module, type Provider, type Type } from '@nestjs/common';
import type { ApiModuleDefinition } from '../../app/index.ts';
import { authCore } from '../auth/module.ts';
import { LoginThrottle } from '../auth/throttle.ts';
import { ACCEPT_THROTTLE, AcceptInviteController } from './accept.controller.ts';
import { accessChangesProvider } from './access-changes.ts';
import { DefaultInviteDelivery, INVITE_DELIVERY, type InviteDelivery } from './invite-delivery.ts';
import { DEFAULT_INVITE_MAIL_LIMITS, INVITE_COOLDOWN, INVITE_LIMITS, InviteCooldown, type InviteMailLimits } from './invite-limits.ts';
import { InvitesController } from './invites.controller.ts';
import { MembersController } from './members.controller.ts';
import { OrgsController } from './orgs.controller.ts';

export const ORGS_CONTROLLERS = [OrgsController, MembersController, InvitesController, AcceptInviteController];

export interface OrgsModuleOptions {
  /** Tests pass their own; default: SMTP of the sign-in settings, or a logging stand-in without SMTP_URL. */
  readonly delivery?: InviteDelivery;
  /** Tests pass smaller ones; default DEFAULT_INVITE_MAIL_LIMITS (INTERIM, Q-104). */
  readonly inviteLimits?: InviteMailLimits;
}

/** The providers of the module: the letter of an invite, the live connections (REALTIME when present), the counter of acceptances. */
export function orgsProviders(options: OrgsModuleOptions = {}): Provider[] {
  const limits = options.inviteLimits ?? DEFAULT_INVITE_MAIL_LIMITS;
  return [
    options.delivery === undefined ? { provide: INVITE_DELIVERY, useClass: DefaultInviteDelivery } : { provide: INVITE_DELIVERY, useValue: options.delivery },
    accessChangesProvider,
    { provide: ACCEPT_THROTTLE, useFactory: () => new LoginThrottle() },
    { provide: INVITE_LIMITS, useValue: limits },
    { provide: INVITE_COOLDOWN, useFactory: () => new InviteCooldown(limits.cooldownMs) },
  ];
}

/** The module on the sign-in services of `core` (authCore of the process, or the one a test built with its own settings). */
export function defineOrgsModule(core: Type<unknown>, options: OrgsModuleOptions = {}): Type<unknown> {
  class OrgsModule {}
  Module({ imports: [core], controllers: ORGS_CONTROLLERS, providers: orgsProviders(options) })(OrgsModule);
  return OrgsModule;
}

export const apiModule: ApiModuleDefinition = { name: 'orgs', module: defineOrgsModule(authCore) };

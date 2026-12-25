// Companies and their people (T-031, T-158): create, read and change a company, leave it, transfer its ownership (T-383); members, roles, environment scopes and teams;
// invites (list, send, send again, revoke, accept). API tokens, the audit log, usage and exports are the tokens and audit modules (T-150).
// The services of sign-in (sessions, the password hasher, the settings) come from `authCore`, the same instances. See README.md here.
import { Module, type Provider, type Type } from '@nestjs/common';
import type { ApiModuleDefinition } from '../../app/index.ts';
import { authCore } from '../auth/module.ts';
import { LoginThrottle } from '../auth/throttle.ts';
import { ACCEPT_THROTTLE, AcceptInviteController, PREVIEW_EMAIL } from './accept.controller.ts';
import { accessChangesProvider } from './access-changes.ts';
import { INVITE_DELIVERY, type InviteDelivery, OutboxInviteDelivery } from './invite-delivery.ts';
import { DEFAULT_INVITE_MAIL_LIMITS, INVITE_COOLDOWN, INVITE_LIMITS, InviteCooldown, type InviteMailLimits } from './invite-limits.ts';
import { InvitesController } from './invites.controller.ts';
import { MembersController } from './members.controller.ts';
import { MFA_SWITCH, MFA_SWITCH_RULES, type MfaSwitchRule } from './mfa-policy.ts';
import { configuredRegions } from '@dozor/contracts/common';
import { COMPANY_REGIONS } from './regions.ts';
import { OrgsController } from './orgs.controller.ts';
import { OWNERSHIP_MAIL, type OwnershipMail, OutboxOwnershipMail } from './ownership-mail.ts';
import { PREVIEW_EMAIL_MODES, type PreviewEmail } from './preview.ts';
import { TransferOwnershipController } from './transfer.controller.ts';

export const ORGS_CONTROLLERS = [OrgsController, MembersController, InvitesController, AcceptInviteController, TransferOwnershipController];

export interface OrgsModuleOptions {
  /** Tests pass their own; default: the outbox row of the letter (kind invite_email), sent by the worker (T-251). */
  readonly delivery?: InviteDelivery;
  /** Tests pass their own; default: the outbox rows of the letters to both owners (kind ownership_email, T-420). */
  readonly ownershipMail?: OwnershipMail;
  /** Tests pass smaller ones; default DEFAULT_INVITE_MAIL_LIMITS (INTERIM, Q-104). */
  readonly inviteLimits?: InviteMailLimits;
  /** How `GET /invites/{token}` shows the invited address: an open product point (T-250), so there is no default. */
  readonly previewEmail: PreviewEmail;
  /** What switching the company-required second factor on demands of the owner: an open product point (T-382), so there is no default. */
  readonly mfaSwitch: MfaSwitchRule;
}

/** The providers of the module: the letter of an invite, the live connections (REALTIME when present), the counter of acceptances. */
export function orgsProviders(options: OrgsModuleOptions): Provider[] {
  const limits = options.inviteLimits ?? DEFAULT_INVITE_MAIL_LIMITS;
  if (!PREVIEW_EMAIL_MODES.includes(options.previewEmail)) throw new Error('orgs: previewEmail is full or masked');
  if (!MFA_SWITCH_RULES.includes(options.mfaSwitch)) throw new Error('orgs: mfaSwitch is own_second_factor or none');
  return [
    options.delivery === undefined ? { provide: INVITE_DELIVERY, useClass: OutboxInviteDelivery } : { provide: INVITE_DELIVERY, useValue: options.delivery },
    options.ownershipMail === undefined ? { provide: OWNERSHIP_MAIL, useClass: OutboxOwnershipMail } : { provide: OWNERSHIP_MAIL, useValue: options.ownershipMail },
    { provide: COMPANY_REGIONS, useValue: configuredRegions(process.env['DOZOR_REGIONS']) },
    accessChangesProvider,
    { provide: ACCEPT_THROTTLE, useFactory: () => new LoginThrottle() },
    { provide: PREVIEW_EMAIL, useValue: options.previewEmail },
    { provide: MFA_SWITCH, useValue: options.mfaSwitch },
    { provide: INVITE_LIMITS, useValue: limits },
    { provide: INVITE_COOLDOWN, useFactory: () => new InviteCooldown(limits.cooldownMs, limits.dailyPerAddress, limits.windowMs) },
  ];
}

/** The module on the sign-in services of `core` (authCore of the process, or the one a test built with its own settings). */
export function defineOrgsModule(core: Type<unknown>, options: OrgsModuleOptions): Type<unknown> {
  class OrgsModule {}
  Module({ imports: [core], controllers: ORGS_CONTROLLERS, providers: orgsProviders(options) })(OrgsModule);
  return OrgsModule;
}

/**
 * INTERIM (T-250, open product point): the preview shows the invited address in full. Web A5 fills the read-only address field of the
 * new account with it and checks the password against it; masking would break both, and the link alone accepts the invite anyway.
 */
export const SHIPPED_PREVIEW_EMAIL: PreviewEmail = 'full';

/**
 * INTERIM (T-382, open product point): switching the company-required second factor on needs the owner's own second factor first, so
 * the click that requires it cannot shut the owner out of the company (the usual rule of other services).
 */
export const SHIPPED_MFA_SWITCH: MfaSwitchRule = 'own_second_factor';

export const apiModule: ApiModuleDefinition = { name: 'orgs', module: defineOrgsModule(authCore, { previewEmail: SHIPPED_PREVIEW_EMAIL, mfaSwitch: SHIPPED_MFA_SWITCH }) };

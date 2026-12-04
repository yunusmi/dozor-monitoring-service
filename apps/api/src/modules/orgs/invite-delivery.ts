// How the link of an invite reaches the invited address. The token exists only here and in the link: the database keeps its hash.
// The delivery is called inside the transaction that creates the invite, so a delivery that writes an outbox row commits or rolls back
// with the invite. There is no such outbox for mail yet (core has none; the ops outbox of T-023 knows notify, webhook and status_email),
// so the default delivery refuses: an invite that nobody can receive is not created (503), instead of a pending invite that never
// arrives. A real delivery replaces UnconfiguredInviteDelivery in module.ts.
import { Injectable } from '@nestjs/common';
import type { Secret } from '@dozor/crypto/redact';
import type { TenantScope } from '@dozor/database/client';
import { ApiError, type ApiModels } from '../../app/index.ts';

export const INVITE_DELIVERY = Symbol('dozor.orgs.invite-delivery');

export interface InviteLetter {
  readonly inviteId: string;
  readonly email: string;
  readonly expiresAt: Date;
  /** The user id of the sender (the mail may name them). */
  readonly invitedBy: string;
  /** Shown once in the link, never logged, never stored. */
  readonly token: Secret<string>;
}

export interface InviteDelivery {
  /** In the transaction of the invite (`scope`): queue the letter, or throw to refuse the invite. */
  deliver(scope: TenantScope<ApiModels>, letter: InviteLetter): Promise<void>;
}

@Injectable()
export class UnconfiguredInviteDelivery implements InviteDelivery {
  deliver(): Promise<void> {
    return Promise.reject(new ApiError('unavailable', 'invites cannot be sent yet'));
  }
}

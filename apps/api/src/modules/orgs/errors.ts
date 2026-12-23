// The answers of core (MemberChangeError, InviteAcceptError, EnvironmentSetError) as errors of the API. One place, so that every route
// says the same for the same rule. A message is a short English text without any value of the request.
import type { EnvironmentSetError, InviteAcceptError } from '@dozor/core/config';
import { ApiError, FoundationError } from '../../app/index.ts';

/** The first error decides; this order puts the reason a client can act on first. */
const PRIORITY: readonly InviteAcceptError[] = [
  'not_allowed',
  'target_is_owner',
  'self_removal_is_leaving',
  'last_owner',
  'owner_via_transfer_only',
  'role_invalid',
  'owner_cannot_be_limited',
  'env_scope_invalid',
  'env_scope_empty',
  'env_scope_unknown',
  'invite_accepted',
  'invite_expired',
  'already_member',
  'inviter_lost_rights',
  'transfer_to_self',
  'transfer_target_limited',
  'target_role_invalid',
  'owner_count_invalid',
];

/** The first error of the list by PRIORITY, or null for none. */
export function firstError<E extends InviteAcceptError>(errors: readonly E[]): E | null {
  if (errors.length === 0) return null;
  for (const code of PRIORITY) if ((errors as readonly InviteAcceptError[]).includes(code)) return code as E;
  // An error core added later and this list does not know: refused, never ignored.
  return errors[0] ?? null;
}

/** One error of core as an ApiError. A corrupt stored row (owner count, role) is a fault of the server, not of the request. */
export function memberError(code: InviteAcceptError): Error {
  switch (code) {
    case 'not_allowed':
      return new ApiError('forbidden', 'your role does not allow this');
    case 'target_is_owner':
      return new ApiError('forbidden', 'only an owner may change or remove an owner');
    case 'self_removal_is_leaving':
      return new ApiError('invalid_state', 'remove yourself by leaving the company');
    case 'last_owner':
      return new ApiError('conflict', 'the company needs at least one owner');
    case 'owner_via_transfer_only':
      return new ApiError('validation_failed', 'ownership is transferred, not assigned', { field: 'body.role' });
    case 'role_invalid':
      return new ApiError('validation_failed', 'not a role that can be given', { field: 'body.role' });
    case 'owner_cannot_be_limited':
      return new ApiError('validation_failed', 'an owner is never limited to some environments', { field: 'body.env_scope' });
    case 'env_scope_invalid':
      return new ApiError('validation_failed', 'not a list of environments', { field: 'body.env_scope' });
    case 'env_scope_empty':
      return new ApiError('validation_failed', 'a limited scope names at least one environment', { field: 'body.env_scope' });
    case 'env_scope_unknown':
      return new ApiError('validation_failed', 'an environment of the scope does not exist', { field: 'body.env_scope' });
    case 'already_member':
      return new ApiError('conflict', 'this address is already a member', { field: 'body.email' });
    case 'invite_accepted':
      return new ApiError('token_invalid', 'the invite has been used');
    case 'invite_expired':
      return new ApiError('token_expired', 'the invite has expired');
    case 'inviter_lost_rights':
      return new ApiError('invalid_state', 'the invite is no longer valid, ask for a new one');
    case 'transfer_to_self':
    case 'transfer_target_limited':
      return new ApiError('invalid_state', 'ownership cannot be transferred to this member', { field: 'body.user_id' });
    case 'target_role_invalid':
    case 'owner_count_invalid':
      return new FoundationError(`stored membership is not valid (${code})`);
    default:
      return new FoundationError('an unknown rule of core refused the change');
  }
}

/** Throws the first error of the list, if any. */
export function refuse(errors: readonly InviteAcceptError[]): void {
  const first = firstError(errors);
  if (first !== null) throw memberError(first);
}

/** The first problem of the environments of a new company, with the field it is about. */
export function environmentSetError(errors: readonly EnvironmentSetError[]): ApiError | null {
  const [first] = errors;
  if (first === undefined) return null;
  switch (first.code) {
    case 'production_required':
      return new ApiError('validation_failed', 'production is mandatory', { field: 'body.environments' });
    case 'env_name':
      return new ApiError('validation_failed', `environment name: ${first.error}`, { field: `body.environments.${first.index}.name` });
    case 'env_key':
      return new ApiError('validation_failed', `environment key: ${first.error}`, { field: `body.environments.${first.index}.key` });
    default:
      return new ApiError('validation_failed', 'the environments are not valid', { field: 'body.environments' });
  }
}

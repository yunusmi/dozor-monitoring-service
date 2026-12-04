// Account endpoints that packages/contracts does not have yet. PROPOSALS for packages/contracts (not owned by T-030): when they land
// there, these descriptors are deleted and the routes import the contract ones.
import { z } from 'zod';
import { BackupCode, LoginPassword } from '@dozor/contracts/auth';
import { defineEndpoint, NewPassword, NONE, NoContent, SixDigitCode, USER } from '@dozor/contracts/common';
import { MfaEnableResponse } from '@dozor/contracts/me';

/** "Sign out everywhere else": every session of the person except the one of this request. */
export const meSessionsRevokeOthers = defineEndpoint({
  ...NONE,
  id: 'me.sessions.revokeOthers',
  minRole: 'user',
  method: 'DELETE',
  path: '/api/v1/me/sessions',
  auth: USER,
  response: NoContent,
  status: 204,
  summary: 'Sign out every other session',
});

/** Change the password with the current one; the other sessions end. */
export const mePasswordChange = defineEndpoint({
  ...NONE,
  id: 'me.password.change',
  minRole: 'user',
  method: 'POST',
  path: '/api/v1/me/password',
  auth: USER,
  body: z.strictObject({ current_password: LoginPassword, password: NewPassword }),
  response: NoContent,
  status: 204,
  summary: 'Change the password',
});

/** A current TOTP code or a backup code confirms a change of the second factor. */
export const SecondFactorProof = z.union([z.strictObject({ code: SixDigitCode }), z.strictObject({ backup_code: BackupCode })]);

/** T-036 assumption 9: a new set of backup codes (the old set stops working), shown once. */
export const meMfaBackupCodes = defineEndpoint({
  ...NONE,
  id: 'me.mfa.backupCodes',
  minRole: 'user',
  storeResponse: false,
  method: 'POST',
  path: '/api/v1/me/mfa/backup-codes',
  auth: USER,
  body: SecondFactorProof,
  response: MfaEnableResponse,
  status: 200,
  summary: 'Replace the backup codes, get the new ones once',
});

/** Turn the second factor off (a company policy that demands it is not modelled yet). */
export const meMfaDisable = defineEndpoint({
  ...NONE,
  id: 'me.mfa.disable',
  minRole: 'user',
  method: 'POST',
  path: '/api/v1/me/mfa/disable',
  auth: USER,
  body: SecondFactorProof,
  response: NoContent,
  status: 204,
  summary: 'Turn the second factor off',
});

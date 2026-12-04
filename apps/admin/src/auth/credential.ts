// The operator credential is its own thing (operator.ts of T-086): `dz_op_` + 32 random bytes in base64url (43 characters).
// It lives in memory only (Session.tsx): never in localStorage, sessionStorage, a cookie or the URL, and this app does not read the
// tenant web app's session or cookies.
export const OPERATOR_PREFIX = 'dz_op_';
const CREDENTIAL = /^dz_op_[A-Za-z0-9_-]{43}$/;

export function isOperatorCredential(value: string): boolean {
  return CREDENTIAL.test(value);
}

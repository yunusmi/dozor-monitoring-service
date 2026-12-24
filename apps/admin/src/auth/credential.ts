// The operator credential is its own thing (`@dozor/contracts/admin`, T-198): `dz_op_` + 32 random bytes in base64url (43 characters).
// It lives in memory only (Session.tsx): never in localStorage, sessionStorage, a cookie or the URL, and this app does not read the
// tenant web app's session or cookies. It leaves the tab only as the Bearer header of http.ts.
// The pattern is the contract's OPERATOR_CREDENTIAL_PATTERN, kept here as a copy so the bundle does not carry zod; contract.test.ts
// pins the two together.
export const OPERATOR_PREFIX = 'dz_op_';
export const CREDENTIAL_PATTERN = /^dz_op_[A-Za-z0-9_-]{43}$/;

export function isOperatorCredential(value: string): boolean {
  return CREDENTIAL_PATTERN.test(value);
}

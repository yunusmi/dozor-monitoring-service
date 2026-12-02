export {
  enrolTotp,
  MAX_TOTP_ACCOUNT_LENGTH,
  MAX_TOTP_INPUT_LENGTH,
  MAX_TOTP_ISSUER_LENGTH,
  MAX_TOTP_PERIOD_SECONDS,
  MAX_TOTP_WINDOW,
  MIN_TOTP_PERIOD_SECONDS,
  TOTP_DIGITS,
  TOTP_SECRET_BYTES,
  TotpError,
  verifyTotp,
} from './totp.ts';
export type {
  TotpCheck,
  TotpDigits,
  TotpEnrolment,
  TotpEnrolmentInput,
  TotpErrorCode,
  TotpParams,
  TotpVerification,
} from './totp.ts';

// Which names (object keys, headers, parameters) announce a secret or personal data.

/** Substrings of the name in lower case without separators: `x-api-key`, `apiKey` and `API_KEY` all become `apikey`. */
const SENSITIVE_PARTS = [
  'password', 'passwd', 'passphrase', 'pwd', 'secret', 'token', 'apikey', 'accesskey', 'privatekey', 'signingkey',
  'encryptionkey', 'masterkey', 'authorization', 'cookie', 'credential', 'connectionstring', 'connectionuri', 'databaseurl',
  'redisurl', 'amqpurl', 'backupcode', 'recoverycode', 'pairingcode', 'emailcode', 'verificationcode', 'otpauth',
  'qrpayload', 'sessionid', 'csrf', 'valueenc', 'signature', 'email', 'phone', 'парол', 'токен', 'секрет',
] as const;

/** Whole words of the name: too short to be searched as a substring (`pass` in `bypass`, `pin` in `ping`). */
const SENSITIVE_WORDS: ReadonlySet<string> = new Set([
  'pass', 'auth', 'pin', 'otp', 'totp', 'hmac', 'jwt', 'sid', 'dsn', 'bearer',
]);

/** Headers whose value has spaces, commas and quotes: in text it goes to the end of the line. */
const LINE_PARTS = ['authorization', 'cookie'] as const;

const MAX_KEY_LENGTH = 256;

export type KeyRule = 'secret' | 'code' | 'plain';

function normalise(key: string): string {
  return key.toLowerCase().replace(/[^a-z0-9а-яё]/g, '');
}

function words(key: string): string[] {
  return key
    .replace(/([a-z0-9])([A-Z])/g, '$1 $2')
    .toLowerCase()
    .split(/[^a-z0-9]+/);
}

/** `code` is special: an error code stays readable, a one-time or OAuth code does not (see isHarmlessCode). */
export function keyRule(key: string): KeyRule {
  if (key.length > MAX_KEY_LENGTH) return 'secret';
  const flat = normalise(key);
  if (SENSITIVE_PARTS.some((part) => flat.includes(part))) return 'secret';
  if (words(key).some((word) => SENSITIVE_WORDS.has(word))) return 'secret';
  return flat === 'code' || flat === 'codes' ? 'code' : 'plain';
}

export function isLineKey(key: string): boolean {
  const flat = normalise(key);
  return LINE_PARTS.some((part) => flat.includes(part));
}

/** Error names (`not_found`, `ECONNREFUSED`), SQLSTATE and numbers of up to five digits. */
export function isHarmlessCode(value: string): boolean {
  return /^(?:[A-Za-z]{1,32}(?:[_.-][A-Za-z]{1,32}){0,8}|[0-9A-Z]{5}|[0-9]{1,5})$/.test(value);
}

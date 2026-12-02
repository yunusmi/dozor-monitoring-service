// Which names (object keys, headers, parameters) announce a secret or personal data.

/** Substrings of the name in lower case without separators: `x-api-key`, `apiKey` and `API_KEY` all become `apikey`. */
const SENSITIVE_PARTS = [
  'password', 'passwd', 'passphrase', 'passcode', 'pwd', 'pswd', 'secret', 'token', 'apikey', 'accesskey', 'accountkey', 'privatekey',
  'signingkey', 'encryptionkey', 'masterkey', 'authorization', 'cookie', 'credential', 'connectionstring', 'connectionuri', 'databaseurl',
  'redisurl', 'amqpurl', 'webhookurl', 'hookurl', 'backupcode', 'recoverycode', 'pairingcode', 'emailcode', 'verificationcode', 'otpauth',
  'qrpayload', 'sessionid', 'sessid', 'csrf', 'valueenc', 'signature', 'mnemonic', 'datavalues', 'email', 'phone', 'парол', 'токен', 'секрет',
  'телефон', 'почт',
] as const;

/** Whole words of the name: too short to be searched as a substring (`pass` in `bypass`, `pin` in `ping`). */
const SENSITIVE_WORDS: ReadonlySet<string> = new Set([
  'pass', 'pw', 'auth', 'pin', 'otp', 'totp', 'hmac', 'jwt', 'sid', 'sig', 'dsn', 'bearer', 'salt', 'seed', 'cred', 'creds',
]);

/** Headers whose value has spaces, commas and quotes: in text it goes to the end of the line. */
const LINE_PARTS = ['authorization', 'cookie'] as const;

const CODE_KEYS: ReadonlySet<string> = new Set(['code', 'codes', 'код', 'коды']);

/** `{name: 'Authorization', value: '...'}`, `{k: 'Authorization', v: '...'}` (headers of checks) and similar pairs. */
const PAIR_NAMES: ReadonlySet<string> = new Set([
  'name', 'key', 'k', 'header', 'headername', 'path', 'field', 'fieldname', 'param', 'paramname', 'parameter', 'variable', 'attribute', 'property',
]);
const PAIR_VALUES: ReadonlySet<string> = new Set([
  'value', 'values', 'v', 'val', 'input', 'received', 'headervalue', 'fieldvalue', 'paramvalue', 'stringvalue', 'content', 'data', 'text',
]);

const MAX_KEY_LENGTH = 256;

export type KeyRule = 'secret' | 'code' | 'plain';
export type PairRole = 'name' | 'value' | 'none';

function normalise(key: string): string {
  return key.normalize('NFKC').toLowerCase().replace(/[^a-z0-9а-яё]/g, '');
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
  return CODE_KEYS.has(flat) ? 'code' : 'plain';
}

/** The rule of a name that is itself a value: an element of a list, a command line option, the `name` of a pair. */
export function nameRule(name: string): KeyRule {
  return keyRule(name.replace(/^-{1,2}/, ''));
}

export function isLineKey(key: string): boolean {
  const flat = normalise(key);
  return LINE_PARTS.some((part) => flat.includes(part));
}

export function pairRole(key: string): PairRole {
  if (key.length > 32) return 'none';
  // The last segment of a path: `headers[0].name`.
  const flat = normalise(key.slice(key.lastIndexOf('.') + 1));
  return PAIR_NAMES.has(flat) ? 'name' : PAIR_VALUES.has(flat) ? 'value' : 'none';
}

/** Error names (`not_found`, `ECONNREFUSED`), SQLSTATE and numbers of up to five digits. */
export function isHarmlessCode(value: string): boolean {
  return /^(?:[A-Za-z]{1,32}(?:[_.-][A-Za-z]{1,32}){0,8}|[0-9A-Z]{5}|[0-9]{1,5})$/.test(value);
}

/** Unmistakably a one-time code or a long random one, whatever stands around it. */
export function isOneTimeCode(value: string): boolean {
  return /^[0-9]{6,10}$/.test(value) || (value.length >= 16 && /^[A-Za-z0-9_-]+$/.test(value) && /[0-9]/.test(value));
}

/** Options of known commands whose value is a password: `mysql -pVALUE`, `redis-cli -a VALUE`. */
const COMMAND_OPTIONS: ReadonlyMap<string, readonly string[]> = new Map([
  ['mysql', ['-p']],
  ['mysqldump', ['-p']],
  ['mysqladmin', ['-p']],
  ['mariadb', ['-p']],
  ['mongo', ['-p']],
  ['mongosh', ['-p']],
  ['mongodump', ['-p']],
  ['sshpass', ['-p']],
  ['docker', ['-p']],
  ['podman', ['-p']],
  ['redis-cli', ['-a']],
  ['valkey-cli', ['-a']],
  ['ldapsearch', ['-w']],
  ['curl', ['-u', '-U', '--user', '--proxy-user']],
  ['wget', ['--user']],
]);

/** Password options of a command given by name or path; empty for any other word. */
export function passwordOptions(command: string): readonly string[] {
  const base = command.slice(Math.max(command.lastIndexOf('/'), command.lastIndexOf('\\')) + 1);
  return COMMAND_OPTIONS.get(base.replace(/\.exe$/i, '')) ?? [];
}

export const COMMAND_NAMES: readonly string[] = [...COMMAND_OPTIONS.keys()];

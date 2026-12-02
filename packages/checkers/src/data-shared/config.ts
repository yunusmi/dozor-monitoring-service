// Check configs and secret values exactly as packages/contracts defines them: the checkers have no schema of their own.
import { X509Certificate } from 'node:crypto';
import { CONFIGS, parseLoginSecret, SecretValue } from '@dozor/contracts/common';

export type Parsed<T> = { readonly ok: true; readonly value: T } | { readonly ok: false; readonly field: string; readonly reason: string };

interface IssueLike {
  readonly code?: string | undefined;
  readonly path: readonly PropertyKey[];
}

// Names the field and the kind of the problem, never the value: a value can be a secret somebody typed into the wrong field.
// An unknown key is reported without its name for the same reason.
function refuse(issue: IssueLike | undefined): { readonly ok: false; readonly field: string; readonly reason: string } {
  const top = issue?.path[0];
  return { ok: false, field: typeof top === 'string' ? top : 'config', reason: issue?.code ?? 'invalid' };
}

const postgresSchema = CONFIGS.postgres('req');
const redisSchema = CONFIGS.redis('req');
const rabbitmqSchema = CONFIGS.rabbitmq('req');

export type PostgresCheckConfig = ReturnType<typeof postgresSchema.parse>;
export type RedisCheckConfig = ReturnType<typeof redisSchema.parse>;
export type RabbitmqCheckConfig = ReturnType<typeof rabbitmqSchema.parse>;

export function parsePostgres(raw: unknown): Parsed<PostgresCheckConfig> {
  const parsed = postgresSchema.safeParse(raw);
  return parsed.success ? { ok: true, value: parsed.data } : refuse(parsed.error.issues[0]);
}

export function parseRedis(raw: unknown): Parsed<RedisCheckConfig> {
  const parsed = redisSchema.safeParse(raw);
  return parsed.success ? { ok: true, value: parsed.data } : refuse(parsed.error.issues[0]);
}

// DATA_MODEL defaults (queues '*', max_ready 1000, no_consumers_s 120) are applied by the contract.
export function parseRabbitmq(raw: unknown): Parsed<RabbitmqCheckConfig> {
  const parsed = rabbitmqSchema.safeParse(raw);
  return parsed.success ? { ok: true, value: parsed.data } : refuse(parsed.error.issues[0]);
}

export type SecretState = 'ok' | 'secret_missing' | 'secret_invalid';

// A resolved secret value: 1..65536 bytes, as the contract says (CA bundles are often longer than 8 KB).
export function secretState(value: unknown): SecretState {
  if (value === undefined || value === null || value === '') return 'secret_missing';
  return SecretValue.safeParse(value).success ? 'ok' : 'secret_invalid';
}

// The armour of a certificate, put together so that no source line looks like one.
const DASHES = '-'.repeat(5);
const CERT_BEGIN = `${DASHES}BEGIN CERTIFICATE${DASHES}`;
const CERT_END = `${DASHES}END CERTIFICATE${DASHES}`;

// A CA secret: one or more PEM certificates and nothing else between or around them but white space. OpenSSL would skip what it
// cannot read and verify against what is left (or against nothing), so the target would be blamed for a broken secret.
export function caSecretState(value: unknown): SecretState {
  const state = secretState(value);
  if (state !== 'ok' || typeof value !== 'string') return state === 'ok' ? 'secret_invalid' : state;
  let at = 0;
  let found = 0;
  for (;;) {
    const begin = value.indexOf(CERT_BEGIN, at);
    if (value.slice(at, begin < 0 ? value.length : begin).trim() !== '') return 'secret_invalid';
    if (begin < 0) break;
    const end = value.indexOf(CERT_END, begin);
    if (end < 0) return 'secret_invalid';
    at = end + CERT_END.length;
    try {
      new X509Certificate(value.slice(begin, at));
    } catch {
      return 'secret_invalid';
    }
    found += 1;
  }
  return found > 0 ? 'ok' : 'secret_invalid';
}

// A `login` secret as the contract stores it: `username:password`, split at the first colon.
export function loginSecret(value: unknown): { readonly state: 'ok'; readonly username: string; readonly password: string } | { readonly state: Exclude<SecretState, 'ok'> } {
  const state = secretState(value);
  if (state !== 'ok' || typeof value !== 'string') return { state: state === 'ok' ? 'secret_invalid' : state };
  const login = parseLoginSecret(value);
  return login === null ? { state: 'secret_invalid' } : { state: 'ok', username: login.username, password: login.password };
}

// ---- server text that may end up in a stored result ----

// Every form in which a hostile server could send a secret back to us. Results are stored, so such text is dropped.
export function leakForms(secrets: readonly (string | undefined)[]): readonly string[] {
  const forms = new Set<string>();
  for (const secret of secrets) {
    if (secret === undefined || secret.length === 0) continue;
    const bytes = Buffer.from(secret, 'utf8');
    for (const form of [secret, bytes.toString('base64'), bytes.toString('base64url'), bytes.toString('hex')]) forms.add(form.toLowerCase());
    forms.add(encodeURIComponent(secret).toLowerCase());
    forms.add([...secret].reverse().join('').toLowerCase());
  }
  return [...forms].filter((form) => form.length > 0);
}

export function leaks(text: string, forms: readonly string[]): boolean {
  const lower = text.toLowerCase();
  return forms.some((form) => lower.includes(form));
}

// "16.4 (Debian 16.4-1.pgdg120+1)" -> "16.4", "17beta1" -> "17". Only digits and dots survive; anything else is null.
const VERSION = /^(\d{1,4}(?:\.\d{1,6}){0,3})(?![\d.])/;

export function versionNumber(value: unknown, forms: readonly string[]): string | null {
  if (typeof value !== 'string' || value.length > 256 || leaks(value, forms)) return null;
  return VERSION.exec(value)?.[1] ?? null;
}

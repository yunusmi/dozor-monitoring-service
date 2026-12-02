// Test support: finds properties of a schema that can carry a secret value.
import { SECRET_NAME_PATTERN } from './common/index.ts';
import { isSecretReference, rec, unwrap, walk } from './common/schema-walk.ts';

export const FORBIDDEN_NAMES: ReadonlySet<string> = new Set([
  'value', 'values', 'password', 'password_hash', 'totp_secret', 'totp_secret_enc', 'value_enc', 'token_hash', 'hmac_secret',
  'secret', 'push_token', 'private_key', 'api_key', 'client_secret', 'bot_token', 'ca', 'auth', 'token', 'access_token',
  'refresh_token', 'backup_codes', 'otpauth_url', 'action_token', 'mfa_ticket', 'ticket', 'passphrase', 'credentials',
  'authorization', 'cookie', 'session_token', 'ca_cert', 'connection_string', 'dsn', 'hmac', 'signing_key', 'encryption_key',
  'sha256_secret', 'webhook_secret',
]);

/**
 * Names found in a schema that can carry a secret value, as `path.name`. `allowed` are the names a one-time issue may
 * carry. A `{secret: name}` reference is fine only when `secret` is a pattern-checked, bounded name. A free-form
 * `unknown`/`any` node is reported too, unless a check bounds it (it could hold anything).
 */
export function leakedNames(schema: unknown, allowed: readonly string[]): string[] {
  const found: string[] = [];
  walk(schema, (n, path) => {
    if ((n.type === 'unknown' || n.type === 'any') && !(Array.isArray(n.def['checks']) && n.def['checks'].length > 0)) {
      found.push(`${path} (unbounded ${n.type})`);
    }
    if (n.type !== 'object' || isSecretReference(n, SECRET_NAME_PATTERN)) return;
    for (const [name, child] of Object.entries(rec(n.def['shape']) ?? {})) {
      if (!FORBIDDEN_NAMES.has(name) || allowed.includes(name)) continue;
      const inner = unwrap(child);
      if (inner !== null && isSecretReference(inner, SECRET_NAME_PATTERN)) continue;
      found.push(`${path}.${name}`);
    }
  });
  return found;
}

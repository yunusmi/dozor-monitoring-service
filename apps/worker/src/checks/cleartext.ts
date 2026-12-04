// Credentials that a check would send over the internet in clear text. From the cloud the path to the target is the public internet,
// so a password without TLS is readable on the way. Whether the cloud sends it anyway is an open question (Q-86); the interim rule
// (rules.ts CLEARTEXT_CREDENTIALS = 'refuse') refuses such a run before any secret leaves the runner: no_data cleartext_credentials
// (configuration), the same rule the Kafka checker applies to SASL PLAIN without TLS.
import type { CloudKind } from './task.ts';

const field = (config: unknown, name: string): unknown =>
  typeof config === 'object' && config !== null ? (config as Record<string, unknown>)[name] : undefined;

// Fail closed: only an explicit `true` TLS flag or an https:// address counts as encrypted. A missing, unknown or malformed value
// (a future contract default, a non-boolean, a scheme we do not know) counts as cleartext.
const encrypted = (flag: unknown): boolean => flag === true;
const httpsUrl = (url: unknown): boolean => typeof url === 'string' && url.toLowerCase().startsWith('https://');

/** The field whose secret would travel unencrypted, or null. `config` is the contract-parsed config. */
export function cleartextCredentials(kind: CloudKind, config: unknown, baseUrl: string | null): string | null {
  switch (kind) {
    case 'postgres':
      // the password is required; without ssl the login exchange (cleartext or md5 by the server's choice) is in the open
      return encrypted(field(config, 'ssl')) ? null : 'password';
    case 'redis':
      return field(config, 'password') !== undefined && !encrypted(field(config, 'tls')) ? 'password' : null;
    case 'rabbitmq': {
      // the management API takes HTTP basic auth: unless https://, the login is in every request
      return field(config, 'auth') !== undefined && !httpsUrl(field(config, 'mgmt_url')) ? 'auth' : null;
    }
    case 'kafka':
      return field(config, 'sasl') !== undefined && !encrypted(field(config, 'tls')) ? 'auth' : null;
    case 'http': {
      const headers = field(config, 'headers');
      const sendsSecret = Array.isArray(headers) && headers.some((header) => typeof header === 'object' && header !== null && 'secret' in header);
      // a missing base address is not known to be https: refused too, before any secret is decrypted
      return sendsSecret && !httpsUrl(baseUrl) ? 'headers' : null;
    }
    case 'ssl':
    case 'dns':
    case 'tcp':
    case 'k8s':
    case 'node':
      // no credential, or https only (k8s api_url); a node exporter takes a CA, which is not a secret on the wire
      return null;
  }
}

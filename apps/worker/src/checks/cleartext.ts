// Credentials that a check would send over the internet in clear text. From the cloud the path to the target is the public internet,
// so a password without TLS is readable on the way. Whether the cloud sends it anyway is an open question (Q-86); the interim rule
// (rules.ts CLEARTEXT_CREDENTIALS = 'refuse') refuses such a run before any secret leaves the runner: no_data cleartext_credentials
// (configuration), the same rule the Kafka checker applies to SASL PLAIN without TLS.
import type { CloudKind } from './task.ts';

const field = (config: unknown, name: string): unknown =>
  typeof config === 'object' && config !== null ? (config as Record<string, unknown>)[name] : undefined;

/** The field whose secret would travel unencrypted, or null. `config` is the contract-parsed config. */
export function cleartextCredentials(kind: CloudKind, config: unknown, baseUrl: string | null): string | null {
  switch (kind) {
    case 'postgres':
      // the password is required; without ssl the login exchange (cleartext or md5 by the server's choice) is in the open
      return field(config, 'ssl') === false ? 'password' : null;
    case 'redis':
      return field(config, 'tls') === false && field(config, 'password') !== undefined ? 'password' : null;
    case 'rabbitmq': {
      // the management API takes HTTP basic auth: over http:// the login is in every request
      const url = field(config, 'mgmt_url');
      return typeof url === 'string' && url.toLowerCase().startsWith('http://') ? 'auth' : null;
    }
    case 'kafka':
      return field(config, 'sasl') !== undefined && field(config, 'tls') === false ? 'auth' : null;
    case 'http': {
      const headers = field(config, 'headers');
      const sendsSecret = Array.isArray(headers) && headers.some((header) => typeof header === 'object' && header !== null && 'secret' in header);
      return sendsSecret && baseUrl !== null && baseUrl.toLowerCase().startsWith('http://') ? 'headers' : null;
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

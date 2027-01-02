// From a config of @dozor/contracts (as stored, secrets by name) to what a checker runs.
// The validate* functions of the checkers are for the moment the check is saved: what they refuse would never run.
import type { DnsConfig, HttpConfig, SslConfig, TcpConfig } from '@dozor/contracts/common';
import type { DnsCheckConfig } from './dns.ts';
import { type CheckHeader, type SecretInHeader, secretForHeader } from './headers.ts';
import type { HttpCheckConfig } from './http.ts';
import type { SslCheckConfig } from './ssl.ts';
import type { TcpCheckConfig } from './tcp.ts';

type Output<F extends (mode: 'req') => { readonly _zod: { readonly output: unknown } }> = ReturnType<F>['_zod']['output'];

export interface ContractConfig {
  readonly http: Output<typeof HttpConfig>;
  readonly ssl: Output<typeof SslConfig>;
  readonly dns: Output<typeof DnsConfig>;
  readonly tcp: Output<typeof TcpConfig>;
}

type ContractHeader = NonNullable<ContractConfig['http']['headers']>[number];

function toHeader(header: ContractHeader, secret: (name: string) => string, rule: SecretInHeader): CheckHeader {
  if (!('secret' in header)) return { name: header.k, value: header.v, secret: false };
  const secretValue = secretForHeader(secret(header.secret), rule);
  return { name: header.k, value: `${header.prefix ?? ''}${secretValue}`, secret: true, secretValue };
}

// `secret` returns the value for the environment of the run and throws when there is none. `rule`: how a secret becomes a
// header value; the moment a secret is saved checks it with secretHeaderIssues and the same rule.
export function toHttpConfig(config: ContractConfig['http'], baseUrl: string, secret: (name: string) => string, rule: SecretInHeader): HttpCheckConfig {
  const { json_path: jsonPath, equals, gte, lte, max_ms: maxMs, status } = config.expect;
  return {
    baseUrl,
    method: config.method,
    path: config.path,
    headers: (config.headers ?? []).map((header) => toHeader(header, secret, rule)),
    expect: {
      status,
      ...(jsonPath === undefined ? {} : { json_path: jsonPath }),
      ...(gte === undefined ? {} : { gte }),
      ...(lte === undefined ? {} : { lte }),
      ...(equals === undefined ? {} : { equals }),
      ...(maxMs === undefined ? {} : { max_ms: maxMs }),
    },
  };
}

export const toSslConfig = (config: ContractConfig['ssl']): SslCheckConfig => ({
  host: config.host,
  port: config.port,
  thresholds: { warning: config.warn_days, critical: config.crit_days },
});

export const toDnsConfig = (config: ContractConfig['dns']): DnsCheckConfig => ({
  name: config.name,
  type: config.type,
  resolver: config.resolver,
  expect_cidr: config.expect_cidr,
  max_ms: config.max_ms,
});

export const toTcpConfig = (config: ContractConfig['tcp']): TcpCheckConfig => ({ host: config.host, port: config.port, banner: config.banner });

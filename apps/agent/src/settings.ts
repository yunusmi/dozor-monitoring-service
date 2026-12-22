// Local settings of the agent, from the environment of its process (docker -e, Helm values, a systemd unit).
// The token is read once and removed from process.env right away; the agent keeps it wrapped in a Secret and puts it only into
// the Authorization header of the connection. Removing it from process.env does not remove it from the environment block the
// process was started with: /proc/<pid>/environ, `docker inspect` and the unit file still show DOZOR_TOKEN. That is why
// DOZOR_TOKEN_FILE (a Docker or Kubernetes secret mounted as a file) is the recommended way in.
import { readFileSync } from 'node:fs';
import { hostname as osHostname } from 'node:os';
import {
  DISCOVERY_PRIVATE_RANGES,
  MAX_DISCOVERY_ADDRESSES,
  MAX_DISCOVERY_NETWORKS,
  discoveryNetworksProblem,
  type DiscoveryNetworksProblem,
} from '@dozor/contracts/agents';
import { regionEndpoints, REGION_HOSTS } from '@dozor/contracts/common';
import { parseCidr } from '@dozor/checkers/cloud';
import { Secret } from './log/redaction.ts';

export const AGENT_TOKEN = /^dz_agent_[0-9A-Za-z]{49}$/;
const MAX_TOKEN_FILE_BYTES = 1024;
const MAX_CA_FILE_BYTES = 256 * 1024;
const MAX_CIDRS = 100;
/** Discovery never looks at more addresses than this, whatever networks are named (the contract's rule, T-414). */
export const MAX_DISCOVERY_HOSTS = MAX_DISCOVERY_ADDRESSES;

export interface Settings {
  /** `wss://<host>/agent`: a host of a region of the contract, or the origin named by DOZOR_URL. Never carries the token. */
  readonly url: string;
  readonly token: Secret<string>;
  /** The name the agent introduces itself with (hello.hostname). */
  readonly name: string;
  /** PEM of an extra authority for the server certificate (a stand of its own), trusted besides the roots of Node; null: the roots only. */
  readonly serverCa: string | null;
  /** The networks the customer allows the checks to reach (NetworkPolicy allow_list); no default. */
  readonly allowCidrs: readonly string[];
  readonly denyCidrs: readonly string[];
  /** null: no consent, discovery never runs. */
  readonly discovery: { readonly cidrs: readonly string[] } | null;
  /** Memory for parallel runs; null: derived from the heap limit. */
  readonly memoryMb: number | null;
  readonly logLevel: 'debug' | 'info' | 'warn' | 'error';
}

export class SettingsError extends Error {
  /** The name of the variable; never its value. */
  readonly variable: string;
  constructor(variable: string, message: string) {
    super(`${variable}: ${message}`);
    this.name = 'SettingsError';
    this.variable = variable;
  }
}

type Env = Record<string, string | undefined>;

interface Io {
  readonly readFile: (path: string) => Buffer;
  readonly hostname: () => string;
}

const nodeIo: Io = { readFile: (path) => readFileSync(path), hostname: osHostname };

function serverUrl(env: Env): string {
  const region = env.DOZOR_REGION;
  const origin = env.DOZOR_URL;
  if ((region === undefined || region === '') === (origin === undefined || origin === '')) {
    throw new SettingsError('DOZOR_REGION', 'set exactly one of DOZOR_REGION (ru, eu) and DOZOR_URL');
  }
  if (region !== undefined && region !== '') {
    if (!(region in REGION_HOSTS)) throw new SettingsError('DOZOR_REGION', 'unknown region (ru or eu)');
    return regionEndpoints(region as keyof typeof REGION_HOSTS).agent;
  }
  let url: URL;
  try {
    url = new URL(origin ?? '');
  } catch {
    throw new SettingsError('DOZOR_URL', 'not a URL');
  }
  // https only: the token travels in this connection
  if (url.protocol !== 'https:' && url.protocol !== 'wss:') throw new SettingsError('DOZOR_URL', 'https only');
  if (url.username !== '' || url.password !== '') throw new SettingsError('DOZOR_URL', 'no credentials in the URL');
  if (url.search !== '' || url.hash !== '' || (url.pathname !== '/' && url.pathname !== '/agent')) {
    throw new SettingsError('DOZOR_URL', 'an origin only (https://host[:port])');
  }
  return `wss://${url.host}/agent`;
}

function readToken(env: Env, io: Io): Secret<string> {
  const inline = env.DOZOR_TOKEN;
  const file = env.DOZOR_TOKEN_FILE;
  // removed from process.env before anything can fail (child processes and dumps of process.env do not get it)
  delete env.DOZOR_TOKEN;
  const hasInline = inline !== undefined && inline !== '';
  const hasFile = file !== undefined && file !== '';
  if (hasInline === hasFile) throw new SettingsError('DOZOR_TOKEN', 'set exactly one of DOZOR_TOKEN and DOZOR_TOKEN_FILE');
  let value: string;
  if (hasInline) value = inline;
  else {
    let bytes: Buffer;
    try {
      bytes = io.readFile(file ?? '');
    } catch {
      throw new SettingsError('DOZOR_TOKEN_FILE', 'cannot be read');
    }
    if (bytes.length > MAX_TOKEN_FILE_BYTES) throw new SettingsError('DOZOR_TOKEN_FILE', 'too large');
    value = bytes.toString('utf8').replace(/\r?\n$/, '');
    bytes.fill(0);
  }
  if (!AGENT_TOKEN.test(value)) throw new SettingsError(hasInline ? 'DOZOR_TOKEN' : 'DOZOR_TOKEN_FILE', 'not an agent token (dz_agent_...)');
  return new Secret(value);
}

function cidrList(env: Env, variable: string, required: boolean): readonly string[] {
  const raw = env[variable] ?? '';
  const items = raw
    .split(',')
    .map((item) => item.trim())
    .filter((item) => item !== '');
  if (required && items.length === 0) throw new SettingsError(variable, 'name the networks the checks may reach, as CIDRs');
  if (items.length > MAX_CIDRS) throw new SettingsError(variable, `at most ${MAX_CIDRS} networks`);
  for (const item of items) if (parseCidr(item) === null) throw new SettingsError(variable, 'not a CIDR list');
  return items;
}

/**
 * Why the networks may not be scanned, in the words of the onboarding form (O4) and of the agents page (T3), which take the same
 * rule; the entries themselves are not repeated. null: the networks may be scanned.
 */
export function discoveryCidrsProblemText(problem: DiscoveryNetworksProblem): string | null {
  switch (problem.kind) {
    case 'empty':
      return 'name the networks discovery may scan, as CIDRs';
    case 'too_many':
      return `at most ${MAX_DISCOVERY_NETWORKS} networks`;
    case 'invalid':
      return 'IPv4 networks in CIDR notation without host bits only (10.0.4.0/24)';
    case 'not_private':
      return `private networks only (${DISCOVERY_PRIVATE_RANGES.join(', ')})`;
    case 'too_large':
      return `at most ${MAX_DISCOVERY_ADDRESSES} addresses together, the networks hold ${problem.addresses}`;
    // a limit of the allow list the install commands build; the agent checks its own DOZOR_ALLOW_CIDRS (cidrList), and this
    // reason comes last, so ignoring it hides no other one
    case 'allow_too_many':
      return null;
  }
}

function discovery(env: Env): Settings['discovery'] {
  const consent = env.DOZOR_DISCOVERY ?? '';
  if (consent === '' || consent === 'off') return null;
  // the one word that gives the consent: a typo or "true" does not
  if (consent !== 'consent') throw new SettingsError('DOZOR_DISCOVERY', 'set it to "consent" to allow discovery, or leave it empty');
  const cidrs = (env.DOZOR_DISCOVERY_CIDRS ?? '')
    .split(',')
    .map((item) => item.trim())
    .filter((item) => item !== '');
  // the rule of the contract (packages/contracts agents/discovery-networks.ts), the one the forms and POST /agents apply
  const problem = discoveryNetworksProblem(cidrs);
  const text = problem === null ? null : discoveryCidrsProblemText(problem);
  if (text !== null) throw new SettingsError('DOZOR_DISCOVERY_CIDRS', text);
  return { cidrs };
}

function serverCa(env: Env, io: Io): string | null {
  const file = env.DOZOR_CA_FILE;
  if (file === undefined || file === '') return null;
  let bytes: Buffer;
  try {
    bytes = io.readFile(file);
  } catch {
    throw new SettingsError('DOZOR_CA_FILE', 'cannot be read');
  }
  if (bytes.length > MAX_CA_FILE_BYTES || !bytes.toString('latin1').includes('-----BEGIN CERTIFICATE-----')) {
    throw new SettingsError('DOZOR_CA_FILE', 'not a PEM certificate bundle');
  }
  return bytes.toString('latin1');
}

function memoryMb(env: Env): number | null {
  const raw = env.DOZOR_MEMORY_MB;
  if (raw === undefined || raw === '') return null;
  if (!/^\d{2,6}$/.test(raw) || Number(raw) < 64) throw new SettingsError('DOZOR_MEMORY_MB', 'whole megabytes, at least 64');
  return Number(raw);
}

function logLevel(env: Env): Settings['logLevel'] {
  const raw = env.DOZOR_LOG_LEVEL ?? 'info';
  if (raw === 'debug' || raw === 'info' || raw === 'warn' || raw === 'error') return raw;
  throw new SettingsError('DOZOR_LOG_LEVEL', 'debug, info, warn or error');
}

function agentName(env: Env, io: Io): string {
  const raw = (env.AGENT_NAME ?? '').trim() || io.hostname().trim() || 'dozor-agent';
  if (raw.length > 253 || /[\u0000-\u001f\u007f]/.test(raw)) throw new SettingsError('AGENT_NAME', 'at most 253 printable characters');
  return raw;
}

/** Reads the settings. `env` is changed: the token variable is removed from it. */
export function loadSettings(env: Env, io: Io = nodeIo): Settings {
  // the token first: it leaves the environment even when another variable is wrong
  const token = readToken(env, io);
  return {
    url: serverUrl(env),
    token,
    name: agentName(env, io),
    serverCa: serverCa(env, io),
    allowCidrs: cidrList(env, 'DOZOR_ALLOW_CIDRS', true),
    denyCidrs: cidrList(env, 'DOZOR_DENY_CIDRS', false),
    discovery: discovery(env),
    memoryMb: memoryMb(env),
    logLevel: logLevel(env),
  };
}

export const SETTINGS_HELP = `Dozor agent: checks services in your network and reports to Dozor over one outgoing WSS connection.
It opens no listening port.

Environment:
  DOZOR_REGION          ru or eu: the region of your company (or DOZOR_URL)
  DOZOR_URL             https://<host>[:port] of your Dozor installation (instead of DOZOR_REGION)
  DOZOR_TOKEN_FILE      recommended: a file holding the agent token dz_agent_... (a Docker or Kubernetes secret)
  DOZOR_TOKEN           the token itself, instead of DOZOR_TOKEN_FILE. The agent removes it from its own environment
                        once read, but the environment it was started with still shows it (docker inspect,
                        /proc/<pid>/environ, the unit file): prefer DOZOR_TOKEN_FILE
  DOZOR_ALLOW_CIDRS     required: networks the checks may reach, comma separated (10.0.0.0/8,192.168.1.0/24)
  DOZOR_DENY_CIDRS      networks never reached, comma separated
  DOZOR_CA_FILE         an extra certificate authority for the Dozor server (PEM), trusted besides the usual
                        public ones; the certificate is verified in any case
  AGENT_NAME            the name of this agent (default: the host name)
  DOZOR_DISCOVERY       "consent" allows discovery; anything else: discovery never runs
  DOZOR_DISCOVERY_CIDRS IPv4 networks discovery may look at, comma separated, without host bits (10.0.4.0/24):
                        private ones only (${DISCOVERY_PRIVATE_RANGES.join(', ')}),
                        at most ${MAX_DISCOVERY_NETWORKS} networks and ${MAX_DISCOVERY_HOSTS} addresses together.
                        Discovery only opens a TCP connection to standard ports (PostgreSQL 5432, Redis 6379,
                        RabbitMQ 5672 and 15672, Kafka 9092, Kubernetes API 6443, node-exporter 9100, HTTP 80, 443, 8080)
                        and closes it at once; it sends nothing and reads nothing. Found host:port pairs go to Dozor.
  DOZOR_MEMORY_MB       memory for checks running at the same time (default: half of the heap limit)
  DOZOR_LOG_LEVEL       debug, info, warn or error (default info)

Options:
  --help                this text
  --version             the version
`;

// Install commands of the agent, built from infra/agent/README.md ("Docker", "Kubernetes (Helm)"). The agent token never enters a
// command: it goes into a file or a Secret through `read -s`, so it is not in the shell history, `docker inspect` or `ps`.
// What README fixes and what is built here:
//   DOZOR_TOKEN_FILE   always (the token is a file); DOZOR_TOKEN only for quick trials and is not offered
//   DOZOR_ALLOW_CIDRS  REQUIRED, no default: the caller must have a valid list, otherwise there is no command
//   DOZOR_REGION       ru or eu (hosted service); a self-hosted installation uses DOZOR_URL and is not offered here
//   DOZOR_DISCOVERY=consent + DOZOR_DISCOVERY_CIDRS   only with an explicit consent AND a list; never on by default
//   <registry>/agent:<version> stays a placeholder: the registry is not decided (README)
// the rule of the discovery networks comes through the adapter of O4 (the boundary of @dozor/contracts, T-114): the same parse
import { parseNetworks, type TypedNetworks } from '../onboarding/contract';

export type AgentRegion = 'ru' | 'eu';
export const AGENT_REGIONS: readonly AgentRegion[] = ['ru', 'eu'];
export const MAX_CIDRS = 50;
/** A backslash, spelled so that no escaping of this file can change it. */
const BS = String.fromCharCode(92);
const CONT = ` ${BS}`;

export interface InstallInput {
  readonly name: string;
  readonly region: AgentRegion;
  readonly allowCidrs: readonly string[];
  /** null: no discovery. A list means the person agreed to it. */
  readonly discoveryCidrs: readonly string[] | null;
}

const V4 = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})\/(\d{1,2})$/;
const V6 = /^([0-9a-fA-F:]+)\/(\d{1,3})$/;

/** A network in CIDR notation, IPv4 or IPv6. Strict enough to be safe inside a shell word; the agent validates it again. */
export function isCidr(value: string): boolean {
  const v4 = V4.exec(value);
  if (v4 !== null) {
    const parts = v4.slice(1, 5).map(Number);
    return parts.every((n) => n <= 255) && Number(v4[5]) <= 32;
  }
  const v6 = V6.exec(value);
  if (v6 === null) return false;
  const address = v6[1] as string;
  if (Number(v6[2]) > 128 || !address.includes(':') || address.split('::').length > 2) return false;
  const groups = address.split(':');
  return groups.length <= 8 && groups.every((g) => g.length <= 4);
}

export interface CidrParse {
  readonly cidrs: readonly string[];
  /** The entries that are not a CIDR, as typed. */
  readonly invalid: readonly string[];
  readonly tooMany: boolean;
}

/**
 * The allowed networks (DOZOR_ALLOW_CIDRS): any CIDR, IPv4 or IPv6. Splits on commas, spaces and new lines; duplicates are dropped, the
 * order is kept. Discovery networks have a rule of their own: parseDiscoveryCidrs.
 */
export function parseCidrs(raw: string): CidrParse {
  const items = [...new Set(raw.split(/[\s,]+/).filter((s) => s !== ''))];
  return { cidrs: items.filter(isCidr), invalid: items.filter((s) => !isCidr(s)), tooMany: items.length > MAX_CIDRS };
}

/** `problem` null: the networks may go into DOZOR_DISCOVERY_CIDRS; otherwise the first reason of the contract, the one O4 shows (scanText). */
export type DiscoveryParse = TypedNetworks;

/**
 * The networks discovery may scan (DOZOR_DISCOVERY_CIDRS), split as parseCidrs splits, then the rule of the contract that the agent
 * applies at start, POST /agents and the onboarding form O4 (packages/contracts agents/discovery-networks.ts, T-412, T-414): private
 * IPv4 networks without host bits, at most MAX_DISCOVERY_NETWORKS and MAX_DISCOVERY_ADDRESSES together. A list the agent would refuse
 * never becomes a command.
 */
export function parseDiscoveryCidrs(raw: string): DiscoveryParse {
  return parseNetworks(raw);
}

/** One shell word: safe characters stay as they are, anything else goes into single quotes. */
export function shellWord(value: string): string {
  return /^[A-Za-z0-9._\/:=@%+,-]+$/.test(value) ? value : `'${value.replaceAll("'", `'\\''`)}'`;
}

/** The value of a Helm `--set`: a comma, a backslash, a brace and a dot ends or nests the value; each is escaped, then the shell word. */
function helmEscape(value: string): string {
  return [...value].map((c) => (c === BS || c === ',' || c === '{' || c === '}' ? BS + c : c)).join('');
}

function helmValue(value: string): string {
  return shellWord(helmEscape(value));
}

// Step 1 is its own block and is run ALONE: a prompt inside a pasted block would swallow the next lines as the "token" (no bracketed
// paste, zsh). `bash -c` makes `read -s -p` the same everywhere (zsh's read has other flags); the secret never reaches the history.
/**
 * Docker, step 1: the token goes into a file readable by the owner only, then the file is handed to uid 65532 (the user of the image),
 * so step 2 never prompts. `&&`: a failed read (Ctrl-D) writes no empty file and changes nothing.
 */
export const DOCKER_TOKEN_STEP = `bash -c 'umask 077; read -rs -p "Agent token: " t && printf %s "$t" > dozor-agent.token' && sudo chown 65532:65532 dozor-agent.token`;
/** Helm, step 1: the token goes into a Secret through stdin, no file. */
export const HELM_TOKEN_STEP = `bash -c 'read -rs -p "Agent token: " t && printf %s "$t" | kubectl create secret generic dozor-agent-token --from-file=token=/dev/stdin'`;

export function dockerCommand(input: InstallInput): string {
  const env = [
    `-e DOZOR_REGION=${input.region}`,
    '-e DOZOR_TOKEN_FILE=/run/secrets/dozor_token',
    `-e DOZOR_ALLOW_CIDRS=${shellWord(input.allowCidrs.join(','))}`,
    ...(input.discoveryCidrs === null ? [] : ['-e DOZOR_DISCOVERY=consent', `-e DOZOR_DISCOVERY_CIDRS=${shellWord(input.discoveryCidrs.join(','))}`]),
    `-e AGENT_NAME=${shellWord(input.name)}`,
  ];
  return [
    `docker run -d --name dozor-agent --restart=always${CONT}`,
    `  --read-only --cap-drop=ALL --security-opt no-new-privileges${CONT}`,
    `  -v "$PWD/dozor-agent.token:/run/secrets/dozor_token:ro"${CONT}`,
    ...env.map((line) => `  ${line}${CONT}`),
    '  <registry>/agent:<version>',
  ].join('\n');
}

export function helmCommand(input: InstallInput): string {
  const sets = [
    '--set image.repository=<registry>/agent --set image.tag=<version>',
    `--set region=${input.region}`,
    '--set token.existingSecret=dozor-agent-token',
    `--set ${shellWord(`allowCidrs={${input.allowCidrs.map(helmEscape).join(',')}}`)}`,
    ...(input.discoveryCidrs === null
      ? []
      : ['--set discovery.consent=true', `--set ${shellWord(`discovery.cidrs={${input.discoveryCidrs.map(helmEscape).join(',')}}`)}`]),
    `--set agentName=${helmValue(input.name)}`,
  ];
  return [
    `helm install dozor-agent ./infra/agent/helm${CONT}`,
    ...sets.map((line, i) => `  ${line}${i === sets.length - 1 ? '' : CONT}`),
  ].join('\n');
}

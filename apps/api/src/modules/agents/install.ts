// The install commands of a new agent (O4, T3), after infra/agent/README.md. They never carry the token: it is shown once next to
// them and goes into a file (`read -s`) or a Kubernetes secret, never into a command line, a shell history or `docker inspect`.
//
// OPEN (infra/agent/README.md, T-122): the registry of the image and where the release files are published are not decided. Until
// they are, the commands name them with the same placeholders as the README (`<registry>/agent:<version>`); AgentInstallSettings
// is the one place to set them, the module reads DOZOR_AGENT_IMAGE and DOZOR_AGENT_DOWNLOAD (no other default is invented).
//
// Discovery (T-412) is on only with the consent given at registration (POST /agents `discovery`), for the networks named there.
import { DISCOVERY_PRIVATE_RANGES, discoveryNetworksProblem, networkWithin } from '@dozor/contracts/agents';
export interface AgentInstallSettings {
  /** `registry/agent:version`. */
  readonly image: string;
  /** Where `dozor-agent-X.Y.Z.cjs` with its .sha256 and .sig are published. */
  readonly download: string;
}

export const PLACEHOLDER_INSTALL: AgentInstallSettings = Object.freeze({ image: '<registry>/agent:<version>', download: '<release-url>' });

export function installSettingsFrom(env: Readonly<Record<string, string | undefined>>): AgentInstallSettings {
  const image = env['DOZOR_AGENT_IMAGE'];
  const download = env['DOZOR_AGENT_DOWNLOAD'];
  const usable = (v: string | undefined): v is string => v !== undefined && /^[\x21-\x7e]{1,300}$/.test(v);
  return { image: usable(image) ? image : PLACEHOLDER_INSTALL.image, download: usable(download) ? download : PLACEHOLDER_INSTALL.download };
}

/** A name usable as AGENT_NAME in a shell line: letters, digits, dot, dash and underscore only. */
function shellName(name: string): string {
  const safe = name.replace(/[^A-Za-z0-9._-]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 63);
  return safe === '' ? 'dozor-agent' : safe;
}

/**
 * One word of a POSIX shell (all three commands are bash: `read -rsp`, `<(...)`): safe characters stay as they are, anything else
 * goes into single quotes, where nothing is special but the quote itself, written as `'\''`.
 */
export function shellWord(value: string): string {
  return /^[A-Za-z0-9._/:=@%+,-]+$/.test(value) ? value : `'${value.replaceAll("'", `'\\''`)}'`;
}

const INSTALL_REGIONS: ReadonlySet<string> = new Set(['ru', 'eu']);

/** The networks the checks of a new agent may reach, until the person edits the command (infra/agent/README.md). */
export const DEFAULT_ALLOW_CIDRS: readonly string[] = Object.freeze(['10.0.0.0/8', '192.168.0.0/16']);

/**
 * The agent scans only addresses its allow list also allows, and a found service becomes a check through this agent (O4 «добавить»),
 * so a discovery network outside the default list brings the private range it lies in (DISCOVERY_PRIVATE_RANGES: at most four
 * entries in all, far below the agent's 100), the same width as the defaults.
 */
function allowCidrs(discovery: readonly string[] | null): readonly string[] {
  const out = [...DEFAULT_ALLOW_CIDRS];
  for (const cidr of discovery ?? []) {
    if (out.some((range) => networkWithin(cidr, range))) continue;
    const range = DISCOVERY_PRIVATE_RANGES.find((r) => networkWithin(cidr, r));
    // unreachable after discoveryNetworksProblem; kept so that a change of the rule fails here and not on a customer's host
    if (range === undefined) throw new RangeError('install: a discovery network outside the private ranges');
    out.push(range);
  }
  return out;
}

/**
 * The install commands. `discovery`: null (the default) leaves discovery off; a list is the consent of the person for these networks
 * only and turns it on (DOZOR_DISCOVERY=consent and DOZOR_DISCOVERY_CIDRS, Helm discovery.consent and discovery.cidrs). The list is
 * checked again here against the contract rule: a list it refuses throws, it never reaches a command.
 */
export function installCommands(
  region: 'ru' | 'eu',
  agentName: string,
  settings: AgentInstallSettings,
  discovery: readonly string[] | null = null,
): { docker: string; helm: string; binary: string } {
  // the region comes from the company row: never written into a command unless it is one of the two words
  if (!INSTALL_REGIONS.has(region)) throw new RangeError('install: unknown region');
  if (discovery !== null && discoveryNetworksProblem(discovery) !== null) throw new RangeError('install: discovery networks refused by the contract');
  const name = shellName(agentName);
  const image = settings.image;
  const repository = image.includes(':') ? image.slice(0, image.lastIndexOf(':')) : image;
  const tag = image.includes(':') ? image.slice(image.lastIndexOf(':') + 1) : '<version>';
  const allow = shellWord(allowCidrs(discovery).join(','));
  const scan = discovery === null ? null : shellWord(discovery.join(','));
  const docker = [
    "( umask 077; read -rsp 'Agent token: ' token && printf '%s' \"$token\" > dozor-agent.token; unset token )",
    'sudo chown 65532:65532 dozor-agent.token',
    'docker run -d --name dozor-agent --restart=always \\',
    '  --read-only --cap-drop=ALL --security-opt no-new-privileges \\',
    '  -v "$PWD/dozor-agent.token:/run/secrets/dozor_token:ro" \\',
    `  -e DOZOR_REGION=${region} \\`,
    '  -e DOZOR_TOKEN_FILE=/run/secrets/dozor_token \\',
    `  -e DOZOR_ALLOW_CIDRS=${allow} \\`,
    ...(scan === null ? [] : ['  -e DOZOR_DISCOVERY=consent \\', `  -e DOZOR_DISCOVERY_CIDRS=${scan} \\`]),
    `  -e AGENT_NAME=${name} \\`,
    `  ${image}`,
  ].join('\n');
  const helmList = (key: string, items: readonly string[]): string => shellWord(`${key}={${items.join(',')}}`);
  const helm = [
    "read -rsp 'Agent token: ' token && printf '%s' \"$token\" | kubectl create secret generic dozor-agent-token --from-file=token=/dev/stdin; unset token",
    'helm install dozor-agent ./infra/agent/helm \\',
    `  --set image.repository=${repository} --set image.tag=${tag} \\`,
    `  --set region=${region} \\`,
    '  --set token.existingSecret=dozor-agent-token \\',
    `  --set ${helmList('allowCidrs', allowCidrs(discovery))} \\`,
    ...(discovery === null ? [] : ['  --set discovery.consent=true \\', `  --set ${helmList('discovery.cidrs', discovery)} \\`]),
    `  --set agentName=${name}`,
  ].join('\n');
  const binary = [
    `# ${settings.download}: dozor-agent-X.Y.Z.cjs, .sha256 and .sig; run it only after the signature is valid (Node.js 22.12+)`,
    'sha256sum -c dozor-agent-X.Y.Z.cjs.sha256',
    'openssl pkeyutl -verify -pubin -inkey dozor-release.pub.pem -rawin -in dozor-agent-X.Y.Z.cjs -sigfile <(base64 -d dozor-agent-X.Y.Z.cjs.sig)',
    "( umask 077; read -rsp 'Agent token: ' token && printf '%s' \"$token\" > dozor-agent.token; unset token )",
    [
      `DOZOR_REGION=${region} DOZOR_TOKEN_FILE=$PWD/dozor-agent.token DOZOR_ALLOW_CIDRS=${allow}`,
      ...(scan === null ? [] : [`DOZOR_DISCOVERY=consent DOZOR_DISCOVERY_CIDRS=${scan}`]),
      `AGENT_NAME=${name} ./dozor-agent-X.Y.Z.cjs`,
    ].join(' '),
  ].join('\n');
  return { docker, helm, binary };
}

// The install commands of a new agent (O4, T3), after infra/agent/README.md. They never carry the token: it is shown once next to
// them and goes into a file (`read -s`) or a Kubernetes secret, never into a command line, a shell history or `docker inspect`.
//
// OPEN (infra/agent/README.md, T-122): the registry of the image and where the release files are published are not decided. Until
// they are, the commands name them with the same placeholders as the README (`<registry>/agent:<version>`); AgentInstallSettings
// is the one place to set them, the module reads DOZOR_AGENT_IMAGE and DOZOR_AGENT_DOWNLOAD (no other default is invented).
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

export function installCommands(region: 'ru' | 'eu', agentName: string, settings: AgentInstallSettings): { docker: string; helm: string; binary: string } {
  const name = shellName(agentName);
  const image = settings.image;
  const repository = image.includes(':') ? image.slice(0, image.lastIndexOf(':')) : image;
  const tag = image.includes(':') ? image.slice(image.lastIndexOf(':') + 1) : '<version>';
  const docker = [
    "( umask 077; read -rsp 'Agent token: ' token && printf '%s' \"$token\" > dozor-agent.token; unset token )",
    'sudo chown 65532:65532 dozor-agent.token',
    'docker run -d --name dozor-agent --restart=always \\',
    '  --read-only --cap-drop=ALL --security-opt no-new-privileges \\',
    '  -v "$PWD/dozor-agent.token:/run/secrets/dozor_token:ro" \\',
    `  -e DOZOR_REGION=${region} \\`,
    '  -e DOZOR_TOKEN_FILE=/run/secrets/dozor_token \\',
    '  -e DOZOR_ALLOW_CIDRS=10.0.0.0/8,192.168.0.0/16 \\',
    `  -e AGENT_NAME=${name} \\`,
    `  ${image}`,
  ].join('\n');
  const helm = [
    "read -rsp 'Agent token: ' token && printf '%s' \"$token\" | kubectl create secret generic dozor-agent-token --from-file=token=/dev/stdin; unset token",
    'helm install dozor-agent ./infra/agent/helm \\',
    `  --set image.repository=${repository} --set image.tag=${tag} \\`,
    `  --set region=${region} \\`,
    '  --set token.existingSecret=dozor-agent-token \\',
    "  --set 'allowCidrs={10.0.0.0/8,192.168.0.0/16}' \\",
    `  --set agentName=${name}`,
  ].join('\n');
  const binary = [
    `# ${settings.download}: dozor-agent-X.Y.Z.cjs, .sha256 and .sig; run it only after the signature is valid (Node.js 22.12+)`,
    'sha256sum -c dozor-agent-X.Y.Z.cjs.sha256',
    'openssl pkeyutl -verify -pubin -inkey dozor-release.pub.pem -rawin -in dozor-agent-X.Y.Z.cjs -sigfile <(base64 -d dozor-agent-X.Y.Z.cjs.sig)',
    "( umask 077; read -rsp 'Agent token: ' token && printf '%s' \"$token\" > dozor-agent.token; unset token )",
    `DOZOR_REGION=${region} DOZOR_TOKEN_FILE=$PWD/dozor-agent.token DOZOR_ALLOW_CIDRS=10.0.0.0/8,192.168.0.0/16 AGENT_NAME=${name} ./dozor-agent-X.Y.Z.cjs`,
  ].join('\n');
  return { docker, helm, binary };
}

// A release build injects the version with esbuild `--define:DOZOR_AGENT_VERSION='"X.Y.Z"'` (agent-release.yml, a build from
// source adds `+source`, infra/agent/source.Dockerfile). Without the define (tests, `pnpm dev`) the identifier does not exist and
// `typeof` keeps the fallback instead of throwing.
declare const DOZOR_AGENT_VERSION: string | undefined;

/** The version the agent reports in hello and prints for --version. */
export const AGENT_VERSION: string = typeof DOZOR_AGENT_VERSION === 'string' && DOZOR_AGENT_VERSION !== '' ? DOZOR_AGENT_VERSION : '0.0.0';

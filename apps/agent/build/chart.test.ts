// helm is not part of the toolchain: the chart and the Dockerfile are checked as text (the guarantees that must not be lost).
import { readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';

const infra = join(import.meta.dirname, '..', '..', '..', 'infra', 'agent');
const read = (...parts: string[]): string => readFileSync(join(infra, ...parts), 'utf8');

describe('helm chart', () => {
  const deployment = read('helm', 'templates', 'deployment.yaml');
  const helpers = read('helm', 'templates', '_helpers.tpl');

  it('hardens the container', () => {
    for (const line of ['runAsNonRoot: true', 'allowPrivilegeEscalation: false', 'readOnlyRootFilesystem: true', 'drop: ["ALL"]']) {
      expect(deployment).toContain(line);
    }
  });

  it('passes the token only as a file and never as an env value', () => {
    expect(deployment).toContain('name: DOZOR_TOKEN_FILE');
    expect(deployment).not.toMatch(/name: DOZOR_TOKEN\s*$/m);
    expect(deployment).not.toContain('secretKeyRef');
    expect(deployment).toMatch(/secret:\s+secretName:/);
  });

  it('fails the render without allowCidrs and lists them as DOZOR_ALLOW_CIDRS', () => {
    expect(helpers).toMatch(/if not \.Values\.allowCidrs[^]*fail "allowCidrs is required/);
    expect(deployment).toContain('name: DOZOR_ALLOW_CIDRS');
    expect(read('helm', 'values.yaml')).toMatch(/^allowCidrs: \[\]$/m);
  });

  it('has no Service, no Ingress, no ports and no probes; the NetworkPolicy has no ingress', () => {
    const templates = readdirSync(join(infra, 'helm', 'templates'));
    expect(templates.filter((name) => /service|ingress/i.test(name))).toEqual([]);
    expect(deployment).not.toMatch(/^\s*(ports|containerPort|livenessProbe|readinessProbe):/m);
    const policy = read('helm', 'templates', 'networkpolicy.yaml');
    expect(policy).toContain('ingress: []');
    expect(policy).toContain('- Egress');
  });

  it('the values carry no token', () => {
    expect(read('helm', 'values.yaml')).not.toMatch(/dz_agent_/);
  });
});

describe('Dockerfile', () => {
  const dockerfile = read('Dockerfile');

  it('is one stage on a digest-pinned base, non-root numeric, without HEALTHCHECK and EXPOSE', () => {
    expect(dockerfile.match(/^FROM /gm)).toHaveLength(1);
    expect(dockerfile).toMatch(/@sha256:[0-9a-f]{64}/);
    expect(dockerfile).toMatch(/^USER 65532:65532$/m);
    expect(dockerfile).not.toMatch(/^(HEALTHCHECK|EXPOSE)/m);
    expect(dockerfile).not.toMatch(/latest/);
  });
});

describe('source.Dockerfile (build from the public source)', () => {
  const dockerfile = read('source.Dockerfile');
  const ignore = read('source.Dockerfile.dockerignore');

  it('pins both base images by digest and runs like the release image', () => {
    const bases = [...dockerfile.matchAll(/^ARG (BUILD_IMAGE|RUN_IMAGE)=(\S+)$/gm)].map((m) => m[2]);
    expect(bases).toHaveLength(2);
    for (const base of bases) expect(base).toMatch(/:[\w.-]+@sha256:[0-9a-f]{64}$/);
    expect(dockerfile).toMatch(/^USER 65532:65532$/m);
    expect(dockerfile).not.toMatch(/^(HEALTHCHECK|EXPOSE)/m);
    expect(dockerfile).not.toMatch(/latest/);
    expect(dockerfile).toContain('ENTRYPOINT ["/nodejs/bin/node", "/app/agent.cjs"]');
  });

  it('takes the version from the build argument, marked +source, and checks the result', () => {
    expect(dockerfile).toContain('--define:DOZOR_AGENT_VERSION=\\"${VERSION}+source\\"');
    expect(dockerfile).toContain('test "$(node apps/agent/dist/agent.cjs --version)" = "${VERSION}+source"');
  });

  it('builds the JavaScript on the build platform, so arm64 needs no emulation', () => {
    expect(dockerfile).toMatch(/^FROM --platform=\$BUILDPLATFORM \$\{BUILD_IMAGE\} AS build$/m);
  });

  it('keeps the context to the workspace files and never takes installs, builds or secrets', () => {
    expect(ignore.split('\n')[2]).toBe('*');
    for (const line of ['**/node_modules', '**/dist', '**/.env', '**/.env.*']) expect(ignore).toContain(line);
    expect(dockerfile).not.toMatch(/^COPY \. /m);
  });
});

describe('release archives and the install script', () => {
  it('the Node bundled into the Linux archives is the version of .nvmrc', () => {
    const node = readFileSync(join(infra, '..', '..', '.nvmrc'), 'utf8').trim();
    expect(read('ci', 'archive.sh')).toContain(`node_version=${node}\n`);
  });
});

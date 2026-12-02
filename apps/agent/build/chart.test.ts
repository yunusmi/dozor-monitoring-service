// helm is not part of the toolchain: the chart and the Dockerfile are checked as text (the guarantees that must not be lost).
import { existsSync, readFileSync, readdirSync } from 'node:fs';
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

  it('is multi-stage, non-root numeric, without HEALTHCHECK and EXPOSE', () => {
    expect(dockerfile.match(/^FROM /gm)).toHaveLength(2);
    expect(dockerfile).toMatch(/^USER 65532:65532$/m);
    expect(dockerfile).not.toMatch(/^(HEALTHCHECK|EXPOSE)/m);
    expect(dockerfile).not.toMatch(/latest/);
    expect(existsSync(join(infra, 'Dockerfile.dockerignore'))).toBe(true);
  });
});

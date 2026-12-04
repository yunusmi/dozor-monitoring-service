import { describe, expect, it } from 'vitest';
import { assertNoInlineScript, buildCsp } from './csp';
import { assertProductionBuild, productionBuildProblem } from './guards';

describe('buildCsp', () => {
  it('meta form: exact policy, no inline allowance, no hash, no frame-ancestors', () => {
    expect(buildCsp(false)).toBe(
      "default-src 'none'; script-src 'self'; style-src 'self'; font-src 'self'; img-src 'self' data:; connect-src 'self'; base-uri 'none'; form-action 'self'; object-src 'none'",
    );
  });

  it('never allows inline code', () => {
    for (const form of [false, true]) {
      expect(buildCsp(form)).not.toContain('unsafe-inline');
      expect(buildCsp(form)).not.toContain('sha256-');
      expect(buildCsp(form)).not.toContain('unsafe-eval');
    }
  });

  it('header form adds frame-ancestors none', () => {
    expect(buildCsp(true)).toBe(`${buildCsp(false)}; frame-ancestors 'none'`);
  });
});

describe('assertNoInlineScript', () => {
  it('accepts a page with only a script src', () => {
    expect(() => assertNoInlineScript('<script type="module" src="/src/main.tsx"></script>')).not.toThrow();
  });

  it('throws on an inline script', () => {
    expect(() => assertNoInlineScript('<script>alert(1)</script>')).toThrow(/inline script/);
    expect(() => assertNoInlineScript('<script type="module">import("x")</script>')).toThrow(/inline script/);
  });
});

describe('assertProductionBuild', () => {
  it('refuses a build that vite resolved as non-production (NODE_ENV test, staging, development, from a file or the shell)', () => {
    expect(() => assertProductionBuild({ command: 'build', isProduction: false })).toThrow(/refusing to build/);
    expect(productionBuildProblem({ command: 'build', isProduction: false })).toMatch(/NODE_ENV/);
  });

  it('allows a production build and the dev server', () => {
    expect(productionBuildProblem({ command: 'build', isProduction: true })).toBeNull();
    expect(productionBuildProblem({ command: 'serve', isProduction: false })).toBeNull();
  });
});

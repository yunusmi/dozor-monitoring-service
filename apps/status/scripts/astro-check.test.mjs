// astro-check wrapper (T-180): every way `astro check` can "pass" without having checked anything must be red.
// The process-level cases run the wrapper against a fake `astro` package in a throwaway directory (no real astro, no network).
import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterAll, describe, expect, it } from 'vitest';
import { verdict } from './astro-check.mjs';

const WRAPPER = fileURLToPath(new URL('./astro-check.mjs', import.meta.url));
const GREEN = 'Result (19 files): \n- 0 errors\n- 0 warnings\n- 0 hints\n';
const MISSING =
  '\u001b[31m[ERROR]\u001b[39m [check] The @astrojs/check and typescript packages are required for this command to work.\n';

describe('verdict', () => {
  it('is green when astro exits 0 and reports 0 errors in N > 0 files', () => {
    expect(verdict(0, null, GREEN)).toEqual([]);
  });

  it('is green with colour codes and CRLF line ends', () => {
    expect(verdict(0, null, '\u001b[1mResult (1 file):\u001b[22m \r\n- \u001b[31m0 errors\u001b[39m\r\n')).toEqual([]);
  });

  it('is red when @astrojs/check cannot load: [ERROR] and exit 0 (the T-180 symptom)', () => {
    expect(verdict(0, null, MISSING)).toEqual([
      'astro check printed an [ERROR] line',
      'astro check printed no "Result (N files)" summary with an error count',
    ]);
  });

  it('is red on an [ERROR] line even next to a clean summary', () => {
    expect(verdict(0, null, `${MISSING}${GREEN}`)).toEqual(['astro check printed an [ERROR] line']);
  });

  it('is red on a non-zero exit code', () => {
    expect(verdict(1, null, GREEN)).toEqual(['astro check exited with 1']);
  });

  it('is red when astro was killed', () => {
    expect(verdict(null, 'SIGTERM', GREEN)).toEqual(['astro check was killed by SIGTERM']);
  });

  it('is red on reported errors', () => {
    expect(verdict(1, null, 'Result (19 files): \n- 2 errors\n- 0 warnings\n')).toEqual([
      'astro check exited with 1',
      'astro check reported 2 error(s)',
    ]);
  });

  it('is red when no file was checked', () => {
    expect(verdict(0, null, 'Result (0 files): \n- 0 errors\n')).toEqual(['astro check checked 0 files']);
  });

  it('is red on empty output', () => {
    expect(verdict(0, null, '')).toEqual(['astro check printed no "Result (N files)" summary with an error count']);
  });

  it('is red when the summary has no error count right after it', () => {
    expect(verdict(0, null, 'Result (19 files): \n- 0 warnings\n')).toHaveLength(1);
  });
});

describe('astro-check.mjs process', () => {
  const base = mkdtempSync(path.join(tmpdir(), 'astro check '));
  afterAll(() => rmSync(base, { recursive: true, force: true }));
  let n = 0;

  /** Runs the wrapper in a package whose `astro` bin prints `stdout` and exits with `code`. */
  function run(stdout, code, args = []) {
    const dir = path.join(base, String(n++));
    const astro = path.join(dir, 'node_modules', 'astro');
    mkdirSync(astro, { recursive: true });
    writeFileSync(path.join(dir, 'package.json'), '{"type":"module"}');
    writeFileSync(path.join(astro, 'package.json'), '{"name":"astro","bin":{"astro":"./bin.mjs"}}');
    writeFileSync(
      path.join(astro, 'bin.mjs'),
      `process.stdout.write(${JSON.stringify(stdout)} + JSON.stringify(process.argv.slice(2)) + '\\n');\n` +
        `process.exitCode = ${code};\n`,
    );
    return spawnSync(process.execPath, [WRAPPER, ...args], { cwd: dir, encoding: 'utf8' });
  }

  it('exits 0, streams the output and passes the arguments through when astro check is clean', () => {
    const r = run(GREEN, 0, ['--minimumFailingSeverity', 'warning']);
    expect(r.status).toBe(0);
    expect(r.stdout).toContain('Result (19 files)');
    expect(r.stdout).toContain('["check","--minimumFailingSeverity","warning"]');
  });

  it('exits 1 when astro prints [ERROR] and exits 0', () => {
    const r = run(MISSING, 0);
    expect(r.status).toBe(1);
    expect(r.stdout).toContain('[ERROR]');
    expect(r.stderr).toContain('astro-check: astro check printed an [ERROR] line');
  });

  it('exits 1 when astro reports errors', () => {
    expect(run('Result (3 files): \n- 1 error\n', 1).status).toBe(1);
  });

  it('exits 1 when astro is not installed', () => {
    const dir = path.join(base, 'no-astro');
    mkdirSync(dir, { recursive: true });
    const r = spawnSync(process.execPath, [WRAPPER], { cwd: dir, encoding: 'utf8' });
    expect(r.status).toBe(1);
  });
});

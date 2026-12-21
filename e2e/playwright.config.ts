// Playwright config of the e2e suite (T-120): prototype 1 (outage path) and prototype 2 (sign-up and setup) of the handoff, on a
// LOCAL stand only. Run it with `node e2e/run.mjs` (see README.md). Artifacts go under the OS temp directory, never into the repo.
import { spawnSync } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { defineConfig, devices } from '@playwright/test';
import { SLOT, STAND_STATE, WEB_URL, assertLocal } from './support/env';
import type { Options } from './support/fixtures';

assertLocal('web', WEB_URL);

/**
 * A stand that already answers is reused only when it is the stand of THIS slot started by e2e/stand.mjs: its state file names the
 * slot and the web address, and its three processes still carry the stand's marker. Anything else on the port (another agent's server) makes the run fail at
 * start (Playwright refuses a taken port) instead of testing a stranger's stack.
 */
function commandLine(pid: number): string {
  const out =
    process.platform === 'win32'
      ? spawnSync(
          'powershell',
          ['-NoProfile', '-NonInteractive', '-Command', `(Get-CimInstance Win32_Process -Filter "ProcessId=${pid}").CommandLine`],
          {
            encoding: 'utf8',
          },
        )
      : spawnSync('ps', ['-o', 'args=', '-p', String(pid)], { encoding: 'utf8' });
  return out.status === 0 ? out.stdout.trim() : '';
}

function ourStandRuns(): boolean {
  if (!existsSync(STAND_STATE)) return false;
  try {
    const state = JSON.parse(readFileSync(STAND_STATE, 'utf8')) as {
      slot?: string;
      urls?: { web?: string };
      pids?: Record<string, number>;
    };
    if (state.slot !== SLOT || state.urls?.web !== WEB_URL) return false;
    // the marker of e2e/stand.mjs (node --title=dozor-e2e-<slot>-<name>), so a reused PID is never taken for our stand
    const pids = Object.entries(state.pids ?? {});
    return (
      pids.length === 3 && pids.every(([name, pid]) => commandLine(Number(pid)).includes(`--title=dozor-e2e-${SLOT}-${name}`))
    );
  } catch {
    return false;
  }
}

export const ARTIFACTS = process.env['DOZOR_E2E_ARTIFACTS'] ?? join(tmpdir(), 'dozor-e2e-artifacts');

const desktop = { viewport: { width: 1440, height: 900 } };
const tablet = { viewport: { width: 768, height: 1024 }, isMobile: false, hasTouch: true };
const mobile = { ...devices['iPhone 13'], viewport: { width: 390, height: 844 }, defaultBrowserType: 'chromium' as const };

const matrix = [
  { name: 'desktop', device: desktop },
  { name: 'tablet', device: tablet },
  { name: 'mobile', device: mobile },
] as const;

export default defineConfig<Options>({
  testDir: '.',
  outputDir: join(ARTIFACTS, 'test-results'),
  timeout: 6 * 60_000,
  expect: { timeout: 15_000 },
  fullyParallel: true,
  workers: Number(process.env['DOZOR_E2E_WORKERS'] ?? 6),
  retries: 0,
  reporter: [['list'], ['html', { outputFolder: join(ARTIFACTS, 'report'), open: 'never' }]],
  use: {
    baseURL: WEB_URL,
    locale: 'ru-RU',
    timezoneId: 'Europe/Moscow',
    trace: 'retain-on-failure',
    screenshot: 'only-on-failure',
    actionTimeout: 15_000,
    navigationTimeout: 30_000,
  },
  projects: [
    // Strict: the panel as it ships, no test shim. Reproduces the contract defects between the web client and the API.
    { name: 'contract', testMatch: /contract\.spec\.ts/, use: { ...desktop, theme: 'dark', bridge: false } },
    ...matrix.flatMap(({ name, device }) =>
      (['dark', 'light'] as const).map((theme) => ({
        name: `${name}-${theme}`,
        testMatch: /prototype\d\.spec\.ts/,
        use: { ...device, theme, colorScheme: theme, bridge: true },
      })),
    ),
  ],
  webServer: {
    command: 'node stand.mjs run',
    cwd: __dirname,
    url: `${WEB_URL}/api/v1/me`,
    reuseExistingServer: ourStandRuns(),
    gracefulShutdown: { signal: 'SIGTERM', timeout: 10_000 },
    timeout: 300_000,
    stdout: 'pipe',
    stderr: 'pipe',
  },
});

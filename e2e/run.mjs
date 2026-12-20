#!/usr/bin/env node
// Runs the e2e suite with the Playwright and axe of apps/web (their devDependencies; the repository root has none, and the suite
// adds no package). Arguments go to `playwright test` as they are:
//   node e2e/run.mjs                         every project (3 viewports x 2 themes, plus the strict contract project)
//   node e2e/run.mjs --project=desktop-dark  one project
//   node e2e/run.mjs prototype1              one spec file
// The config starts the local stand itself (e2e/stand.mjs run) unless one already answers on the web port.
import { spawnSync } from 'node:child_process';
import { delimiter, dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const here = dirname(fileURLToPath(import.meta.url));
const web = join(here, '..', 'apps', 'web');
const cli = join(web, 'node_modules', '@playwright', 'test', 'cli.js');
const nodePath = [join(web, 'node_modules'), process.env.NODE_PATH].filter(Boolean).join(delimiter);
const result = spawnSync(
  process.execPath,
  [cli, 'test', '--config', join(here, 'playwright.config.ts'), ...process.argv.slice(2)],
  {
    stdio: 'inherit',
    env: { ...process.env, NODE_PATH: nodePath },
  },
);
process.exit(result.status ?? 1);

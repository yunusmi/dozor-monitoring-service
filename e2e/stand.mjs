#!/usr/bin/env node
// Local stand of the e2e suite (T-120): the API, the worker and the web dev server of THIS checkout on a slot of the shared dev
// stand (infra/dev/README.md). Nothing here touches the shared containers; it starts three node processes and stops only those.
//
//   node e2e/stand.mjs run       migrate the slot, start api + worker + web, wait until they answer, print "stand ready", and stay in
//                                the foreground; Ctrl+C / SIGTERM stops the three processes (Playwright's webServer runs this)
//   node e2e/stand.mjs start     the same, detached (the processes outlive this command), with a state file
//   node e2e/stand.mjs stop      stop the processes of the state file of a detached start (by PID, with their children), nothing else
//   node e2e/stand.mjs status    print the state file and whether the processes answer
//
// Variables (all optional): DOZOR_E2E_SLOT (t120a), DOZOR_E2E_API_PORT (3120), DOZOR_E2E_WEB_PORT (5120), DOZOR_DEV_PG_PORT (54329),
// DOZOR_DEV_AMQP_PORT (56729), DOZOR_DEV_REDIS_PORT (63799), DOZOR_DEV_SMTP_PORT (10259). Only development passwords of the dev
// stand are used (they are documented in infra/dev/README.md). The encryption keyring of the slot is generated once and kept in the
// state folder under the OS temp directory, never in the repository.
import { spawn, spawnSync } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { existsSync, mkdirSync, openSync, readFileSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const env = process.env;
const slot = env.DOZOR_E2E_SLOT ?? 't120a';
if (!/^[a-z][a-z0-9_]{0,39}$/.test(slot)) throw new Error(`DOZOR_E2E_SLOT "${slot}" is not a slot name`);
const ports = {
  api: Number(env.DOZOR_E2E_API_PORT ?? 3120),
  web: Number(env.DOZOR_E2E_WEB_PORT ?? 5120),
  pg: Number(env.DOZOR_DEV_PG_PORT ?? 54329),
  amqp: Number(env.DOZOR_DEV_AMQP_PORT ?? 56729),
  redis: Number(env.DOZOR_DEV_REDIS_PORT ?? 63799),
  smtp: Number(env.DOZOR_DEV_SMTP_PORT ?? 10259),
};
const HOST = '127.0.0.1';
const stateDir = join(tmpdir(), `dozor-e2e-${slot}`);
const stateFile = join(stateDir, 'state.json');

const db = (role, password) => `postgresql://${role}:${password}@${HOST}:${ports.pg}/dozor_${slot}`;
const urls = {
  app: db('dozor_app', 'dev-only-app'),
  system: db('dozor_system', 'dev-only-system'),
  owner: db('dozor_owner', 'dev-only-owner'),
  amqp: `amqp://slot_${slot}:dev-only-rabbit-${slot}@${HOST}:${ports.amqp}/slot_${slot}`,
  redis: `redis://:dev-only-redis@${HOST}:${ports.redis}`,
  api: `http://${HOST}:${ports.api}`,
  web: `http://${HOST}:${ports.web}`,
};

// Fail closed: every target must be this machine.
for (const [name, value] of Object.entries(urls)) {
  const host = new URL(value).hostname;
  if (host !== HOST) throw new Error(`${name} points to "${host}", not ${HOST}: refusing to start`);
}

function keyring() {
  mkdirSync(stateDir, { recursive: true });
  const file = join(stateDir, 'keyring');
  if (!existsSync(file)) writeFileSync(file, `e2e:active:${randomBytes(32).toString('base64')}`, { mode: 0o600 });
  return readFileSync(file, 'utf8').trim();
}

function readState() {
  return existsSync(stateFile) ? JSON.parse(readFileSync(stateFile, 'utf8')) : null;
}

function alive(pid) {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

function killTree(pid) {
  if (!alive(pid)) return;
  if (process.platform === 'win32') spawnSync('taskkill', ['/PID', String(pid), '/T', '/F'], { stdio: 'ignore' });
  else {
    try {
      process.kill(-pid, 'SIGTERM');
    } catch {
      process.kill(pid, 'SIGTERM');
    }
  }
}

async function waitFor(name, url, accept, timeoutMs = 120_000) {
  const until = Date.now() + timeoutMs;
  let last = 'no answer';
  while (Date.now() < until) {
    try {
      const response = await fetch(url, { signal: AbortSignal.timeout(5_000) });
      if (accept(response.status)) return;
      last = `HTTP ${response.status}`;
    } catch (error) {
      last = error instanceof Error ? error.message : String(error);
    }
    await new Promise((resolve) => setTimeout(resolve, 500));
  }
  throw new Error(`${name} did not answer at ${url} within ${timeoutMs} ms (${last}); see the logs in ${stateDir}`);
}

let detachedMode = true;

function launch(name, cwd, args, extraEnv) {
  const log = openSync(join(stateDir, `${name}.log`), 'w');
  const child = spawn(process.execPath, args, {
    cwd: join(root, cwd),
    env: { ...cleanEnv(), ...extraEnv },
    stdio: ['ignore', log, log],
    detached: detachedMode || process.platform !== 'win32',
    windowsHide: true,
  });
  if (detachedMode) child.unref();
  return child.pid;
}

/** The parent environment without anything that could point a process at another database or broker. */
function cleanEnv() {
  const out = {};
  for (const [k, v] of Object.entries(env)) {
    if (/^(DATABASE_|AMQP_|REDIS_|SMTP_|ENCRYPTION_KEY|PUBLIC_URL|WORKER_|NOTIFIER_|VITE_|DOZOR_API_ORIGIN|PORT$|HOST$)/.test(k))
      continue;
    out[k] = v;
  }
  return out;
}

async function start() {
  const previous = readState();
  if (previous !== null && Object.values(previous.pids).some(alive)) {
    throw new Error(`the stand of slot ${slot} is already running (${stateFile}); run "node e2e/stand.mjs stop" first`);
  }
  console.log(`target: api ${urls.api}, web ${urls.web}, database dozor_${slot} on ${HOST}:${ports.pg} (local only)`);
  const key = keyring();
  const migrate = spawnSync('pnpm', ['--filter', '@dozor/database', 'db:migrate'], {
    cwd: root,
    env: { ...cleanEnv(), DATABASE_MIGRATION_URL: urls.owner },
    stdio: 'inherit',
    shell: process.platform === 'win32',
  });
  if (migrate.status !== 0) throw new Error('migration of the slot failed');

  const tsx = join('node_modules', 'tsx', 'dist', 'cli.mjs');
  const pids = {};
  pids.api = launch('api', 'apps/api', [tsx, 'src/main.ts'], {
    NODE_ENV: 'development',
    HOST,
    PORT: String(ports.api),
    DATABASE_URL: urls.app,
    ENCRYPTION_KEY: key,
    AMQP_URL: urls.amqp,
    PUBLIC_URL: urls.web,
    SMTP_URL: `smtp://${HOST}:${ports.smtp}`,
    MAIL_FROM: 'e2e@dozor.example',
    TRUSTED_PROXIES: HOST,
  });
  pids.worker = launch('worker', 'apps/worker', [tsx, 'src/main.ts'], {
    NODE_ENV: 'development',
    DATABASE_URL: urls.app,
    DATABASE_SYSTEM_URL: urls.system,
    AMQP_URL: urls.amqp,
    REDIS_URL: urls.redis,
    WORKER_LOCATIONS: '',
    WORKER_SCHEDULER: 'on',
    ENCRYPTION_KEY: key,
    WORKER_NOTIFIER: 'on',
    NOTIFIER_EMAIL: 'on',
    NOTIFIER_WEBHOOK: 'off',
    NOTIFIER_TELEGRAM: 'off',
    SMTP_HOST: HOST,
    SMTP_PORT: String(ports.smtp),
    SMTP_TLS: 'plain-loopback',
    SMTP_FROM: 'alerts@notify.dozor.example',
    NOTIFIER_MESSAGE_ID_DOMAIN: 'notify.dozor.example',
    PUBLIC_URL: urls.web,
  });
  pids.web = launch(
    'web',
    'apps/web',
    [join('node_modules', 'vite', 'bin', 'vite.js'), '--port', String(ports.web), '--strictPort'],
    {
      DOZOR_API_ORIGIN: urls.api,
    },
  );
  writeFileSync(
    stateFile,
    JSON.stringify({ slot, urls: { api: urls.api, web: urls.web }, ports, pids, startedAt: new Date().toISOString() }, null, 2),
  );
  try {
    await waitFor('api', `${urls.api}/api/v1/me`, (s) => s === 401 || s === 200);
    await waitFor('web', `${urls.web}/`, (s) => s === 200);
    await waitFor('web proxy', `${urls.web}/api/v1/me`, (s) => s === 401 || s === 200);
  } catch (error) {
    stop();
    throw error;
  }
  if (!alive(pids.worker)) {
    stop();
    throw new Error(`the worker exited at start; see ${join(stateDir, 'worker.log')}`);
  }
  console.log(`stand up: ${JSON.stringify({ slot, web: urls.web, api: urls.api, pids })}`);
  console.log(`logs: ${stateDir}`);
}

function stop() {
  const state = readState();
  if (state === null) {
    console.log(`no stand state for slot ${slot}`);
    return;
  }
  for (const [name, pid] of Object.entries(state.pids)) {
    killTree(pid);
    console.log(`stopped ${name} (pid ${pid})`);
  }
  rmSync(stateFile, { force: true });
}

function status() {
  const state = readState();
  if (state === null) return console.log(`no stand state for slot ${slot}`);
  for (const [name, pid] of Object.entries(state.pids)) console.log(`${name}: pid ${pid} ${alive(pid) ? 'alive' : 'gone'}`);
  console.log(JSON.stringify(state.urls));
}

async function run() {
  detachedMode = false;
  await start();
  console.log('stand ready');
  let stopping = false;
  const finish = () => {
    if (stopping) return;
    stopping = true;
    stop();
    process.exit(0);
  };
  process.on('SIGINT', finish);
  process.on('SIGTERM', finish);
  process.on('SIGHUP', finish);
  // Keep the event loop alive; exit as well when a child dies (a stand without its worker is not a stand).
  const state = readState();
  setInterval(() => {
    for (const [name, pid] of Object.entries(state.pids)) {
      if (!alive(pid)) {
        console.error(`${name} (pid ${pid}) exited; stopping the stand, see ${join(stateDir, `${name}.log`)}`);
        finish();
      }
    }
  }, 2_000);
}

const command = process.argv[2];
if (command === 'run') await run();
else if (command === 'start') await start();
else if (command === 'stop') stop();
else if (command === 'status') status();
else {
  console.error('usage: node e2e/stand.mjs start|stop|status');
  process.exit(2);
}

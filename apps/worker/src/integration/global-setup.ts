// Brings the slot database up to the latest migration (db:migrate applies only what is missing) and checks that RabbitMQ and Redis
// answer. Without the stand the run fails here; it never skips.
import { spawnSync } from 'node:child_process';
import { join } from 'node:path';
import { connect } from 'amqplib';
import { Redis } from 'ioredis';
import { AMQP_URL, DATABASE, OWNER_URL, REDIS_URL } from './support.ts';

const DATABASE_PACKAGE = join(import.meta.dirname, '..', '..', '..', '..', 'packages', 'database');

export async function setup(): Promise<void> {
  const env = Object.fromEntries(
    Object.entries(process.env).filter(([key]) => !/^(?:PG|DEBUG$|NODE_ENV$|VITEST|DATABASE_)/.test(key)),
  );
  const migrate = spawnSync(
    process.execPath,
    [
      '--disable-warning=ExperimentalWarning',
      '--experimental-strip-types',
      '../../vitest.workspace.ts',
      'sequelize',
      'db:migrate',
    ],
    {
      cwd: DATABASE_PACKAGE,
      encoding: 'utf8',
      env: { ...env, DATABASE_MIGRATION_URL: OWNER_URL },
      timeout: 300_000,
      killSignal: 'SIGKILL',
    },
  );
  if (migrate.status !== 0) {
    throw new Error(
      `db:migrate on ${DATABASE} failed (is the dev stand up and the slot created?):\n${migrate.stdout}${migrate.stderr}`,
    );
  }
  const model = await connect(AMQP_URL).catch((error: unknown) => {
    throw new Error(`RabbitMQ vhost of the slot is not reachable (${error instanceof Error ? error.name : 'unknown'})`);
  });
  await model.close();
  const redis = new Redis(REDIS_URL, { lazyConnect: true, maxRetriesPerRequest: 1 });
  try {
    await redis.connect();
    await redis.ping();
  } finally {
    redis.disconnect();
  }
}

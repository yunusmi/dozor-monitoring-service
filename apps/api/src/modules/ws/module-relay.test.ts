// Wiring of the relay in the module: AMQP_URL (of the config, through the AMQP_URL token, T-173) unset means no relay, a bad URL fails
// the start, closing the app stops the relay.
import 'reflect-metadata';
import { randomBytes } from 'node:crypto';
import { EventEmitter } from 'node:events';
import { type BeforeApplicationShutdown, Inject, type INestApplication, Injectable, Module as NestModule } from '@nestjs/common';
import { afterEach, describe, expect, it } from 'vitest';
import { parseKeyring } from '@dozor/crypto/keyring';
import { createApi, startFromEnvironment } from '../../app/bootstrap.ts';
import { ConfigError } from '../../app/config.ts';
import { createLogger } from '../../app/logger.ts';
import type { ApiDatabase } from '../../app/tokens.ts';
import { defineWsModule, REALTIME, REALTIME_RELAY, type Realtime, type RelayLifecycle } from './module.ts';
import { MemoryBroker, until } from './testing.ts';

const database = { models: {}, close: () => Promise.resolve() } as unknown as ApiDatabase;
const open: INestApplication[] = [];
const KEY = `k1:active:${randomBytes(32).toString('base64')}`;
const create = async (relay?: Parameters<typeof defineWsModule>[1], amqpUrl?: string | null): Promise<INestApplication> => {
  const app = await createApi({
    database,
    keyring: parseKeyring(KEY),
    logger: createLogger(() => undefined),
    modules: [{ name: 'ws', module: defineWsModule(undefined, relay) }],
    ...(amqpUrl === undefined ? {} : { amqpUrl }),
  });
  open.push(app);
  return app;
};
afterEach(async () => {
  for (const app of open.splice(0)) await app.close();
});

class Model extends EventEmitter {
  closed = false;
  createConfirmChannel() {
    const channel = Object.assign(new EventEmitter(), {
      assertExchange: () => Promise.resolve(),
      assertQueue: () => Promise.resolve({ queue: 'q' }),
      bindQueue: () => Promise.resolve(),
      prefetch: () => Promise.resolve(),
      consume: () => Promise.resolve(),
    });
    return Promise.resolve(channel);
  }
  close() {
    this.closed = true;
    this.emit('close');
    return Promise.resolve();
  }
}

const lifecycleOf = (instance: INestApplication): RelayLifecycle => instance.get<RelayLifecycle>(REALTIME_RELAY, { strict: false });

describe('relay wiring', () => {
  it('AMQP_URL unset: no relay', async () => {
    for (const amqpUrl of [undefined, null]) {
      const app = await create(undefined, amqpUrl);
      expect(app.get<RelayLifecycle>(REALTIME_RELAY, { strict: false }).relay).toBeNull();
    }
  });

  it('the relay takes AMQP_URL from the config token, never from the environment', async () => {
    process.env['AMQP_URL'] = 'amqp://from-the-environment/v';
    try {
      expect(lifecycleOf(await create()).relay).toBeNull();
    } finally {
      delete process.env['AMQP_URL'];
    }
    // Nothing listens on port 1: the relay exists and retries until app.close() stops it.
    const lifecycle = lifecycleOf(await create(undefined, 'amqp://127.0.0.1:1/v'));
    expect(lifecycle.relay).not.toBeNull();
  });

  it('an invalid AMQP_URL fails the start (config.ts, before the database is touched), without the value in the message', async () => {
    for (const value of ['http://u:s3cret@broker/', 'amqp://u:s3cret@broker.internal/v', 'not a url s3cret']) {
      const env = { DATABASE_URL: 'postgresql://dozor_app:pw@127.0.0.1:1/dozor_t173a', ENCRYPTION_KEY: KEY, AMQP_URL: value };
      const start = startFromEnvironment(env, { modulesDir: undefined, logger: createLogger(() => undefined) });
      await expect(start).rejects.toThrow(ConfigError);
      await expect(start).rejects.toThrow(/^AMQP_URL: /);
      await expect(start).rejects.not.toThrow(/s3cret/);
    }
  });

  it('starts with the app and app.close() stops it', async () => {
    const model = new Model();
    const app = await create({ url: 'amqp://broker/v', connect: () => Promise.resolve(model as never) });
    const { relay } = app.get<RelayLifecycle>(REALTIME_RELAY, { strict: false });
    expect(relay).not.toBeNull();
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(relay?.connected).toBe(true);
    await app.close();
    expect(model.closed).toBe(true);
    expect(relay?.connected).toBe(false);
  });

  it('stops only after the HTTP server closed: a change committed while the application shuts down still goes out', async () => {
    const broker = new MemoryBroker();
    const USER = '0190a5b0-0000-7000-8000-0000000000d1';
    // Stands for a request that commits a logout while the server drains: it runs after every onModuleDestroy.
    @Injectable()
    class LateLogout implements BeforeApplicationShutdown {
      constructor(@Inject(REALTIME) private readonly realtime: Realtime) {}
      async beforeApplicationShutdown(): Promise<void> {
        await this.realtime.withCommit((stage) => {
          this.realtime.sessionEnded(stage, USER);
          return Promise.resolve();
        });
      }
    }
    @NestModule({ providers: [LateLogout] })
    class LateModule {}
    const lines: string[] = [];
    const app = await createApi({
      database,
      keyring: parseKeyring(`k1:active:${randomBytes(32).toString('base64')}`),
      logger: createLogger((_level, line) => lines.push(line)),
      modules: [
        { name: 'ws', module: defineWsModule(undefined, { url: 'amqp://memory/v', connect: broker.connect }) },
        { name: 'late', module: LateModule },
      ],
    });
    const { relay } = app.get<RelayLifecycle>(REALTIME_RELAY, { strict: false });
    await until(() => relay?.connected === true);
    await app.close();
    expect(broker.published.map((message) => message.routingKey)).toEqual(['session']);
    expect(relay?.connected).toBe(false);
    expect(lines.join('|')).not.toContain('"code":"closed"');
  });
});

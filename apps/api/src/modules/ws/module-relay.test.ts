// Wiring of the relay in the module: AMQP_URL unset means no relay, a bad URL fails the start, closing the app stops the relay.
import 'reflect-metadata';
import { randomBytes } from 'node:crypto';
import { EventEmitter } from 'node:events';
import { type BeforeApplicationShutdown, Inject, type INestApplication, Injectable, Module as NestModule } from '@nestjs/common';
import { afterEach, describe, expect, it } from 'vitest';
import { parseKeyring } from '@dozor/crypto/keyring';
import { createApi } from '../../app/bootstrap.ts';
import { createLogger } from '../../app/logger.ts';
import type { ApiDatabase } from '../../app/tokens.ts';
import { defineWsModule, REALTIME, REALTIME_RELAY, type Realtime, type RelayLifecycle } from './module.ts';
import { MemoryBroker, until } from './testing.ts';

const database = { models: {}, close: () => Promise.resolve() } as unknown as ApiDatabase;
const open: INestApplication[] = [];
const create = async (relay?: Parameters<typeof defineWsModule>[1]): Promise<INestApplication> => {
  const app = await createApi({
    database,
    keyring: parseKeyring(`k1:active:${randomBytes(32).toString('base64')}`),
    logger: createLogger(() => undefined),
    modules: [{ name: 'ws', module: defineWsModule(undefined, relay) }],
  });
  open.push(app);
  return app;
};
afterEach(async () => {
  delete process.env['AMQP_URL'];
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

describe('relay wiring', () => {
  it('AMQP_URL unset: no relay', async () => {
    delete process.env['AMQP_URL'];
    const app = await create();
    expect(app.get<RelayLifecycle>(REALTIME_RELAY, { strict: false }).relay).toBeNull();
  });

  it('an invalid AMQP_URL fails the start', async () => {
    process.env['AMQP_URL'] = 'http://broker/';
    await expect(create()).rejects.toThrow(/AMQP_URL/);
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

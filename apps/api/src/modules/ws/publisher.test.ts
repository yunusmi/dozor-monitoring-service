// The publish API: events leave only after COMMIT, never after a rollback, never for another company, never malformed.
import { describe, expect, it } from 'vitest';
import type { WsServerEvent } from '@dozor/contracts/ws';
import { CommitCallbacks, type RequestContext } from '../../app/context.ts';
import { FoundationError } from '../../app/errors.ts';
import { type BusMessage, ClusterBus, InProcessBus } from './bus.ts';
import { type CommitHook, CommitStage, RealtimePublisher, validateEvent } from './publisher.ts';

const ORG = '0190a5b0-0000-7000-8000-00000000000a';
const OTHER_ORG = '0190a5b0-0000-7000-8000-00000000000b';
const ENV = '0190a5b0-0000-7000-8000-0000000000e1';
const SERVICE = '0190a5b0-0000-7000-8000-0000000000c1';

const state = (orgId = ORG): WsServerEvent => ({
  type: 'service.state',
  org_id: orgId,
  env_id: ENV,
  at: '2026-12-04T10:00:00.000Z',
  data: { service_id: SERVICE, state: 'critical' },
});

/** A bus that records synchronously. */
function recordingBus(): { bus: { publish(m: BusMessage): void; subscribe(): () => void }; messages: BusMessage[] } {
  const messages: BusMessage[] = [];
  return { messages, bus: { publish: (m) => messages.push(m), subscribe: () => () => undefined } };
}

/** A stand-in of `db.tenant`: runs fn, then "commits" (resolves) or rolls back (rejects). */
async function tenant<T>(orgId: string, fn: (scope: { orgId: string }) => Promise<T>, log: string[]): Promise<T> {
  log.push('begin');
  try {
    const result = await fn({ orgId });
    log.push('commit');
    return result;
  } catch (error) {
    log.push('rollback');
    throw error;
  }
}

describe('RealtimePublisher', () => {
  it('an HTTP handler publishes with the RequestContext as the hook: after the COMMIT of the request, nothing after a rollback', () => {
    // RequestContext satisfies CommitHook through afterCommit (checked by the compiler).
    const asHook = (ctx: RequestContext): CommitHook => ctx;
    expect(asHook).toBeTypeOf('function');
    const { bus, messages } = recordingBus();
    const publisher = new RealtimePublisher(bus, () => undefined);
    // What the pipeline does with ctx.afterCommit: CommitCallbacks, committed after COMMIT or discarded after a rollback.
    const committed = new CommitCallbacks();
    publisher.publish({ afterCommit: (callback) => committed.add(callback) }, { orgId: ORG }, state());
    publisher.sessionEnded({ afterCommit: (callback) => committed.add(callback) }, '0190a5b0-0000-7000-8000-0000000000d1');
    expect(messages).toEqual([]);
    committed.committed(() => undefined);
    expect(messages.map((m) => m.kind)).toEqual(['event', 'session']);
    const rolledBack = new CommitCallbacks();
    publisher.publish({ afterCommit: (callback) => rolledBack.add(callback) }, { orgId: ORG }, state());
    rolledBack.discard();
    rolledBack.committed(() => undefined);
    expect(messages).toHaveLength(2);
  });

  it('publishes a staged event only after the scope committed', async () => {
    const { bus, messages } = recordingBus();
    const publisher = new RealtimePublisher(bus, () => undefined);
    const log: string[] = [];
    await publisher.withCommit((stage) =>
      tenant(
        ORG,
        (scope) => {
          publisher.publish(stage, scope, state());
          log.push(`published ${messages.length}`);
          return Promise.resolve();
        },
        log,
      ),
    );
    expect(log).toEqual(['begin', 'published 0', 'commit']);
    expect(messages).toEqual([{ kind: 'event', event: state() }]);
  });

  it('drops the staged events of a scope that rolled back', async () => {
    const { bus, messages } = recordingBus();
    const publisher = new RealtimePublisher(bus, () => undefined);
    const log: string[] = [];
    await expect(
      publisher.withCommit((stage) =>
        tenant(
          ORG,
          (scope) => {
            publisher.publish(stage, scope, state());
            return Promise.reject(new Error('constraint'));
          },
          log,
        ),
      ),
    ).rejects.toThrow('constraint');
    expect(log).toEqual(['begin', 'rollback']);
    expect(messages).toEqual([]);
  });

  it('refuses an event of another company than its scope, and a malformed one, inside the transaction', () => {
    const publisher = new RealtimePublisher(recordingBus().bus, () => undefined);
    const stage = new CommitStage();
    expect(() => publisher.publish(stage, { orgId: ORG }, state(OTHER_ORG))).toThrow(FoundationError);
    const broken = { ...state(), data: { service_id: 'not-a-uuid', state: 'critical' } } as unknown as WsServerEvent;
    expect(() => publisher.publish(stage, { orgId: ORG }, broken)).toThrow(/data\.service_id/);
    expect(() => publisher.publishCommitted({ ...state(), type: 'secret.leaked' } as unknown as WsServerEvent)).toThrow(FoundationError);
  });

  it('the message of a malformed event names paths, never values', () => {
    const secret = 'password=hunter2';
    let message = '';
    try {
      validateEvent({ ...state(), data: { service_id: secret, state: secret } });
    } catch (error) {
      message = (error as Error).message;
    }
    expect(message).toMatch(/data\.service_id/);
    expect(message).not.toContain('hunter2');
  });

  it('a stage that is over refuses new callbacks; a failing callback does not stop the others', () => {
    const stage = new CommitStage();
    const ran: string[] = [];
    const errors: unknown[] = [];
    stage.afterCommit(() => {
      throw new Error('first');
    });
    stage.afterCommit(() => ran.push('second'));
    stage.committed((error) => errors.push(error));
    expect(ran).toEqual(['second']);
    expect(errors).toHaveLength(1);
    expect(() => stage.afterCommit(() => undefined)).toThrow(FoundationError);
    const dropped = new CommitStage();
    dropped.afterCommit(() => ran.push('never'));
    dropped.discard();
    dropped.committed(() => undefined);
    expect(ran).toEqual(['second']);
  });

  it('company and environment ids leave lower-cased (the web client compares them as strings)', () => {
    const upper = { ...state(), org_id: ORG.toUpperCase(), env_id: ENV.toUpperCase() };
    expect(validateEvent(upper)).toEqual(state());
  });

  it('accessChanged and sessionEnded go to the bus lower-cased, only after the commit', async () => {
    const { bus, messages } = recordingBus();
    const publisher = new RealtimePublisher(bus, () => undefined);
    const USER = '0190a5b0-0000-7000-8000-0000000000d1';
    const log: string[] = [];
    await publisher.withCommit((stage) =>
      tenant(
        ORG,
        () => {
          publisher.accessChanged(stage, ORG.toUpperCase(), null);
          publisher.accessChanged(stage, ORG, USER.toUpperCase());
          publisher.sessionEnded(stage, USER.toUpperCase());
          log.push(`staged ${messages.length}`);
          return Promise.resolve();
        },
        log,
      ),
    );
    expect(log).toEqual(['begin', 'staged 0', 'commit']);
    expect(messages).toEqual([
      { kind: 'access', orgId: ORG, userId: null },
      { kind: 'access', orgId: ORG, userId: USER },
      { kind: 'session', userId: USER },
    ]);
    await expect(
      publisher.withCommit((stage) => {
        publisher.sessionEnded(stage, USER);
        return Promise.reject(new Error('rolled back'));
      }),
    ).rejects.toThrow('rolled back');
    expect(messages).toHaveLength(3);
  });
});

describe('ClusterBus', () => {
  it('delivers locally and sends out; listeners see the local bus only; a failing send never stops the local delivery', async () => {
    const local = new InProcessBus(() => undefined);
    const sent: BusMessage[] = [];
    const errors: unknown[] = [];
    let fail = false;
    const bus = new ClusterBus(
      local,
      {
        send: (message) => {
          if (fail) throw new Error('broker gone');
          sent.push(message);
        },
      },
      (error) => errors.push(error),
    );
    const seen: BusMessage[] = [];
    bus.subscribe((message) => seen.push(message));
    const message: BusMessage = { kind: 'session', userId: 'u' };
    bus.publish(message);
    expect(sent).toEqual([message]);
    fail = true;
    expect(() => bus.publish(message)).not.toThrow();
    expect(errors).toHaveLength(1);
    // What arrives from other processes enters the local bus directly and is never sent on.
    local.publish({ kind: 'access', orgId: 'o', userId: null });
    await new Promise((resolve) => setImmediate(resolve));
    expect(seen.map((m) => m.kind)).toEqual(['session', 'session', 'access']);
    expect(sent).toHaveLength(1);
  });

  it('without a relay it is the local bus alone', async () => {
    const local = new InProcessBus(() => undefined);
    const bus = new ClusterBus(local, null, () => undefined);
    const seen: BusMessage[] = [];
    bus.subscribe((message) => seen.push(message));
    bus.publish({ kind: 'session', userId: 'u' });
    await new Promise((resolve) => setImmediate(resolve));
    expect(seen).toHaveLength(1);
  });
});

describe('InProcessBus', () => {
  it('delivers later, in order, and a throwing listener does not stop the others', async () => {
    const errors: unknown[] = [];
    const bus = new InProcessBus((error) => errors.push(error));
    const seen: string[] = [];
    bus.subscribe(() => {
      throw new Error('bad listener');
    });
    const off = bus.subscribe((m) => seen.push(m.kind === 'access' ? m.orgId : m.kind === 'session' ? m.userId : m.event.type));
    bus.publish({ kind: 'access', orgId: 'a', userId: null });
    bus.publish({ kind: 'access', orgId: 'b', userId: null });
    expect(seen).toEqual([]);
    await new Promise((resolve) => setImmediate(resolve));
    expect(seen).toEqual(['a', 'b']);
    expect(errors).toHaveLength(2);
    off();
    bus.publish({ kind: 'access', orgId: 'c', userId: null });
    await new Promise((resolve) => setImmediate(resolve));
    expect(seen).toEqual(['a', 'b']);
  });
});

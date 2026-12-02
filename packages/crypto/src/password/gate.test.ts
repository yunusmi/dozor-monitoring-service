// The concurrency limit and the hand-over to the library, with argon2 replaced by calls the test finishes itself.
import { hash, verify } from '@node-rs/argon2';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { Secret } from '../redact/index.ts';
import { createPasswordHasher, PasswordError } from './index.ts';
import { internals } from './password.ts';

vi.mock('@node-rs/argon2', async (original) => ({ ...(await original<object>()), hash: vi.fn(), verify: vi.fn() }));
const hashMock = vi.mocked(hash);
const verifyMock = vi.mocked(verify);

const GOOD = '$argon2id$v=19$m=65536,t=3,p=1$4eFihPKcZEX+QLRjRcPIew$Tj5V+pSME0BF+u0dMNFxE1/Zo9uJxUfLmy9T0IEYb8w';

interface Pending {
  readonly bytes: Uint8Array;
  readonly finish: (value: string) => void;
  readonly fail: (error: Error) => void;
}

let pending: Pending[] = [];

beforeEach(() => {
  pending = [];
  hashMock.mockReset();
  verifyMock.mockReset();
  hashMock.mockImplementation(
    (password) =>
      new Promise<string>((resolve, reject) => {
        pending.push({ bytes: password as Uint8Array, finish: resolve, fail: reject });
      }),
  );
});

/** Lets every settled promise continue. */
const flush = (): Promise<void> => new Promise((resolve) => setImmediate(resolve));

async function codeOf(promise: Promise<unknown>): Promise<string> {
  const reason: unknown = await promise.then(
    () => 'resolved',
    (error: unknown) => error,
  );
  return reason instanceof PasswordError ? reason.code : String(reason);
}

describe('bounded concurrency', () => {
  it('runs at most maxConcurrent calls, queues maxQueued, refuses the next one at once, in order', async () => {
    const hasher = createPasswordHasher({ maxConcurrent: 2, maxQueued: 3 });
    const results = Array.from({ length: 5 }, (_, i) => hasher.hash(new Secret(`password ${i}`)));
    const sixth = hasher.hash(new Secret('password 5'));
    expect(await codeOf(sixth)).toBe('busy');
    await flush();
    expect(hashMock).toHaveBeenCalledTimes(2);

    pending[0]?.finish(GOOD);
    await flush();
    expect(hashMock).toHaveBeenCalledTimes(3);
    // First come, first served: the third call is the one that started.
    expect(Buffer.from(pending[2]?.bytes ?? []).toString()).toBe('password 2');

    for (let i = 1; i < 5; i += 1) {
      pending[i]?.finish(GOOD);
      await flush();
    }
    expect(hashMock).toHaveBeenCalledTimes(5);
    expect(await Promise.all(results)).toEqual(Array.from({ length: 5 }, () => GOOD));

    // All slots are free again: two start at once, the queue takes three more.
    const again = Array.from({ length: 5 }, (_, i) => hasher.hash(new Secret(`again ${i}`)));
    await flush();
    expect(hashMock).toHaveBeenCalledTimes(7);
    for (let i = 5; i < 10; i += 1) {
      pending[i]?.finish(GOOD);
      await flush();
    }
    expect(await Promise.all(again)).toHaveLength(5);
  });

  it('a failing call frees its slot and leaks nothing of the library error', async () => {
    const hasher = createPasswordHasher({ maxConcurrent: 1, maxQueued: 1 });
    const first = hasher.hash(new Secret('first password'));
    const second = hasher.hash(new Secret('second password'));
    expect(await codeOf(hasher.hash(new Secret('third password')))).toBe('busy');
    await flush();
    pending[0]?.fail(new Error('Decoding failed for first password'));
    const error: unknown = await first.catch((reason: unknown) => reason);
    expect(error).toBeInstanceOf(PasswordError);
    expect(String(error)).toBe('PasswordError: password operation refused: hash_failed');
    await flush();
    expect(hashMock).toHaveBeenCalledTimes(2);
    pending[1]?.finish(GOOD);
    expect(await second).toBe(GOOD);
  });

  it('verify shares the limit with hash', async () => {
    const hasher = createPasswordHasher({ maxConcurrent: 1, maxQueued: 0 });
    const running = hasher.hash(new Secret('a password'));
    expect(await codeOf(hasher.verify(GOOD, new Secret('a password')))).toBe('busy');
    await flush();
    pending[0]?.finish(GOOD);
    await running;
    verifyMock.mockResolvedValueOnce(true);
    expect(await hasher.verify(GOOD, new Secret('a password'))).toEqual({ ok: true, rehash: false });
  });

  it('maxQueued 0 refuses everything beyond the running calls', async () => {
    const hasher = createPasswordHasher({ maxConcurrent: 2, maxQueued: 0 });
    const running = [hasher.hash(new Secret('one 1')), hasher.hash(new Secret('two 2'))];
    expect(await codeOf(hasher.hash(new Secret('three 3')))).toBe('busy');
    await flush();
    for (const call of pending) call.finish(GOOD);
    expect(await Promise.all(running)).toEqual([GOOD, GOOD]);
  });
});

describe('what reaches the library', () => {
  it('the NFKC bytes of the password, wiped after the call', async () => {
    const hasher = createPasswordHasher({ maxConcurrent: 1, maxQueued: 0 });
    const result = hasher.hash(new Secret('ｐａｓｓ１２'));
    await flush();
    const call = pending[0];
    expect(Buffer.from(call?.bytes ?? []).toString()).toBe('pass12');
    expect(hashMock.mock.calls[0]?.[1]).toEqual({ memoryCost: 65_536, timeCost: 3, parallelism: 1, outputLen: 32, algorithm: 2, version: 1 });
    call?.finish(GOOD);
    await result;
    expect([...(call?.bytes ?? [1])].every((byte) => byte === 0)).toBe(true);
  });

  it('a hash with other parameters from the library is refused, not stored', async () => {
    const hasher = createPasswordHasher({ maxConcurrent: 1, maxQueued: 0 });
    hashMock.mockResolvedValueOnce(GOOD.replace('m=65536', 'm=1'));
    expect(await codeOf(hasher.hash(new Secret('a password')))).toBe('hash_failed');
    hashMock.mockResolvedValueOnce('$argon2i$v=19$m=65536,t=3,p=1$4eFihPKcZEX+QLRjRcPIew$Tj5V+pSME0BF+u0dMNFxE1/Zo9uJxUfLmy9T0IEYb8w');
    expect(await codeOf(hasher.hash(new Secret('a password')))).toBe('hash_failed');
  });

  it('a missing account costs one verification against the dummy hash', async () => {
    const hasher = createPasswordHasher({ maxConcurrent: 1, maxQueued: 0 });
    verifyMock.mockResolvedValue(true);
    expect(await hasher.verify(null, new Secret('a password'))).toEqual({ ok: false });
    expect(verifyMock).toHaveBeenCalledTimes(1);
    expect(verifyMock.mock.calls[0]?.[0]).toBe(internals.DUMMY_HASH);
  });

  it('an invalid stored hash and an impossible password cost no verification', async () => {
    const hasher = createPasswordHasher({ maxConcurrent: 1, maxQueued: 0 });
    expect(await codeOf(hasher.verify('$argon2id$v=19$m=4194304,t=3,p=1$4eFihPKcZEX+QLRjRcPIew$x', new Secret('a password')))).toBe(
      'invalid_hash',
    );
    expect(await hasher.verify(GOOD, new Secret('x'.repeat(300)))).toEqual({ ok: false });
    expect(verifyMock).not.toHaveBeenCalled();
  });

  it('only a true from the library is a match', async () => {
    const hasher = createPasswordHasher({ maxConcurrent: 1, maxQueued: 0 });
    for (const answer of [false, 1, 'true', undefined]) {
      verifyMock.mockResolvedValueOnce(answer as boolean);
      expect(await hasher.verify(GOOD, new Secret('a password'))).toEqual({ ok: false });
    }
    verifyMock.mockRejectedValueOnce(new Error('a password'));
    expect(await codeOf(hasher.verify(GOOD, new Secret('a password')))).toBe('hash_failed');
  });
});

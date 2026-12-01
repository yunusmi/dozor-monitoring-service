import { randomBytes } from 'node:crypto';
import { format, inspect } from 'node:util';
import { describe, expect, it } from 'vitest';
import { Secret } from '../redact/index.ts';
import { KeyringError, parseKeyring } from './index.ts';
import { activeSubkey, KEY_LABELS, subkeyOf } from './keyring.ts';

const material = (): string => randomBytes(32).toString('base64');
const b64 = (bytes: readonly number[]): string => Buffer.from(bytes).toString('base64');
const indexes = Array.from({ length: 32 }, (_, i) => i);

function failure(value: string | undefined): KeyringError {
  try {
    parseKeyring(value);
  } catch (error) {
    if (error instanceof KeyringError) return error;
    throw error;
  }
  throw new Error('the keyring was accepted');
}

describe('parseKeyring', () => {
  it('one key', () => {
    const keyring = parseKeyring(` k1:active:${material()}\n`);
    expect(keyring.activeKeyId).toBe('k1');
    expect(keyring.keyIds).toEqual(['k1']);
  });

  it('several keys: the marked one is active at any position', () => {
    const keyring = parseKeyring(new Secret(`k1:decrypt:${material()}, k2:active:${material()},2025-01:decrypt:${material()}`));
    expect(keyring.activeKeyId).toBe('k2');
    expect(keyring.keyIds).toEqual(['k1', 'k2', '2025-01']);
    expect(keyring.has('k1')).toBe(true);
    expect(keyring.has('k3')).toBe(false);
    expect(keyring.has('__proto__')).toBe(false);
  });

  it('accepts 16 keys and an id of 32 characters, refuses 17 keys', () => {
    const entries = (n: number): string =>
      Array.from({ length: n }, (_, i) => `k${i}:${i === 0 ? 'active' : 'decrypt'}:${material()}`).join(',');
    expect(parseKeyring(entries(16)).keyIds).toHaveLength(16);
    expect(failure(entries(17)).code).toBe('too_many_keys');
    expect(parseKeyring(`${'k'.repeat(32)}:active:${material()}`).keyIds).toEqual(['k'.repeat(32)]);
  });

  it('accepts random keys: the weak key check has no false alarms', () => {
    for (let i = 0; i < 2000; i += 1) parseKeyring(`k:active:${material()}`);
  });

  it('15 distinct bytes are weak, 16 are not', () => {
    const bytes = (distinct: number): number[] => indexes.map((i) => ((i % distinct) * 37 + (i < 16 ? 0 : 1) * (i % 2 ? 0 : 37)) % (distinct * 37));
    expect(new Set(bytes(15)).size).toBe(15);
    expect(failure(`k:active:${b64(bytes(15))}`).code).toBe('weak_key');
    expect(new Set(bytes(16)).size).toBe(16);
    expect(parseKeyring(`k:active:${b64(bytes(16))}`).keyIds).toEqual(['k']);
  });

  const same = material();
  it.each<[string, string | undefined, string, number | null]>([
    ['undefined', undefined, 'missing', null],
    ['empty', '', 'missing', null],
    ['white space', ' \n', 'missing', null],
    ['too long', 'k'.repeat(4097), 'too_long', null],
    ['a bare key without an id', material(), 'bad_entry', 1],
    ['no state', `k1:${material()}`, 'bad_entry', 1],
    ['an unknown state', `k1:primary:${material()}`, 'bad_entry', 1],
    ['a fourth field', `k1:active:${material()}:x`, 'bad_entry', 1],
    ['a trailing comma', `k1:active:${material()},`, 'bad_entry', 2],
    ['an empty id', `:active:${material()}`, 'bad_key_id', 1],
    ['an upper-case id', `K1:active:${material()}`, 'bad_key_id', 1],
    ['an id of 33 characters', `${'k'.repeat(33)}:active:${material()}`, 'bad_key_id', 1],
    ['a repeated id', `k1:active:${material()},k1:decrypt:${material()}`, 'duplicate_key_id', 2],
    ['the same key twice', `k1:active:${same},k2:decrypt:${same}`, 'duplicate_key', 2],
    ['no active key', `k1:decrypt:${material()}`, 'no_active_key', null],
    ['two active keys', `k1:active:${material()},k2:active:${material()}`, 'several_active_keys', 2],
    ['an empty key', 'k1:active:', 'bad_key_encoding', 1],
    ['hex', `k1:active:${randomBytes(32).toString('hex')}`, 'bad_key_length', 1],
    ['no padding', `k1:active:${material().replace(/=+$/, '')}`, 'bad_key_encoding', 1],
    ['base64url', `k1:active:${b64(indexes.map((i) => 255 - i)).replaceAll('/', '_').replaceAll('+', '-')}`, 'bad_key_encoding', 1],
    ['characters outside base64', `k1:active:!${material()}`, 'bad_key_encoding', 1],
    ['31 bytes', `k1:active:${randomBytes(31).toString('base64')}`, 'bad_key_length', 1],
    ['33 bytes', `k1:active:${randomBytes(33).toString('base64')}`, 'bad_key_length', 1],
    ['16 bytes', `k1:active:${randomBytes(16).toString('base64')}`, 'bad_key_length', 1],
    ['all zero', `k1:active:${b64(indexes.map(() => 0))}`, 'weak_key', 1],
    ['all 0xff', `k1:active:${b64(indexes.map(() => 255))}`, 'weak_key', 1],
    ['a counter', `k1:active:${b64(indexes)}`, 'weak_key', 1],
    ['a counter with a step and overflow', `k1:active:${b64(indexes.map((i) => (250 + i * 7) % 256))}`, 'weak_key', 1],
    ['16 bytes twice', `k1:active:${randomTwice()}`, 'weak_key', 1],
    ['typed text', `k1:active:${Buffer.from('Correct-horse_battery.staple!42x').toString('base64')}`, 'weak_key', 1],
  ])('refuses %s', (_name, value, code, entry) => {
    const error = failure(value);
    expect(error.code).toBe(code);
    expect(error.entry).toBe(entry);
  });

  /** 16 distinct bytes without a constant step, repeated: only the check of the repetition refuses it. */
  function randomTwice(): string {
    const half = indexes.slice(0, 16).map((i) => (i * 37 + (i % 3) * 5 + 130) % 256);
    return b64([...half, ...half]);
  }

  it('refuses a wrong type without reading it', () => {
    expect((): unknown => Reflect.apply(parseKeyring, undefined, [{ toString: () => `k1:active:${material()}` }])).toThrow(KeyringError);
    expect((): unknown => Reflect.apply(parseKeyring, undefined, [new Secret(5)])).toThrow(KeyringError);
  });
});

describe('nothing of a key is visible', () => {
  it('in errors', () => {
    const inputs = [`k1:active:${material()},`, `k1:${material()}`, `k1:active:!${material()}`, `K1:active:${material()}`, material()];
    for (const input of inputs) {
      const error = failure(input);
      const shown = inspect(error, { showHidden: true, depth: 10 }) + JSON.stringify(error);
      const chunks = input.split(/[:,]/).filter((part) => part.length > 10);
      expect(chunks.length > 0 && !chunks.some((chunk) => shown.includes(chunk.slice(1, 20)))).toBe(true);
    }
  });

  it('in JSON, inspect, templates, properties and clones', () => {
    const bytes = randomBytes(32);
    const keyring = parseKeyring(`k1:active:${bytes.toString('base64')}`);
    const subkey = activeSubkey(keyring, KEY_LABELS[0]).export();
    const views = [
      JSON.stringify({ keyring }),
      String(keyring),
      format('%s %o %j', keyring, keyring, keyring),
      inspect(keyring, { showHidden: true, depth: 20, customInspect: false }),
      inspect({ nested: [keyring] }, { showHidden: true, depth: 20 }),
      inspect(new Error('x', { cause: keyring })),
      JSON.stringify(structuredClone({ ...keyring })),
    ].join('\n');
    const hidden = [bytes, subkey].flatMap((key) => [
      key.toString('base64'), key.toString('hex'), key.toString('latin1'), [...key].join(','), [...key].join(', '),
    ]);
    expect(hidden.some((form) => views.includes(form.slice(0, 12)))).toBe(false);
    expect(Reflect.ownKeys(keyring)).toEqual([]);
    expect(Object.isFrozen(keyring)).toBe(true);
    expect(String(keyring)).toBe('Keyring(1 keys, active k1)');
    expect(JSON.stringify({ keyring })).toBe('{"keyring":"Keyring(1 keys, active k1)"}');
  });
});

describe('subkeys', () => {
  const keyring = parseKeyring(`k1:active:${material()},k2:decrypt:${material()}`);

  it('differ for every label and every key and are 256 bits', () => {
    const seen = new Set<string>();
    for (const id of keyring.keyIds) {
      for (const label of KEY_LABELS) seen.add(subkeyOf(keyring, id, label)?.export().toString('hex') ?? '');
    }
    expect(seen.size).toBe(keyring.keyIds.length * KEY_LABELS.length);
    expect([...seen].every((item) => item.length === 64)).toBe(true);
  });

  it('are stable, and unknown ids give null', () => {
    const label = KEY_LABELS[0];
    expect(subkeyOf(keyring, 'k1', label)?.equals(activeSubkey(keyring, label))).toBe(true);
    expect(subkeyOf(keyring, 'k3', label)).toBeNull();
    expect(subkeyOf(keyring, '', label)).toBeNull();
  });

  it('a look-alike keyring is refused', () => {
    expect((): unknown => Reflect.apply(subkeyOf, undefined, [{ activeKeyId: 'k1' }, 'k1', KEY_LABELS[0]])).toThrow(TypeError);
  });
});

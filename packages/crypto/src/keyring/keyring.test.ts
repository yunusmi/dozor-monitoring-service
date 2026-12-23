import { createHash, randomBytes } from 'node:crypto';
import { format, inspect } from 'node:util';
import { describe, expect, it } from 'vitest';
import { Secret } from '../redact/index.ts';
import { KeyringError, parseKeyring } from './index.ts';
import { activeSubkey, KEY_LABELS, Keyring, subkeyOf } from './keyring.ts';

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
    // Scattered by a permutation, so that no other check than the number of distinct bytes applies.
    const order = [5, 12, 0, 14, 3, 9, 1, 13, 7, 2, 11, 6, 15, 4, 10, 8, 2, 7, 13, 1, 12, 5, 8, 0, 9, 15, 3, 11, 14, 6, 4, 10];
    const bytes = (distinct: number): number[] => order.map((value) => 130 + (value % distinct) * 7);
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
    ['typed text of 31 characters and a line end', `k1:active:${textKey('Correct-horse_battery.staple!42\n')}`, 'weak_key', 1],
    ['typed text with CRLF and tabs', `k1:active:${textKey('Correct-horse\tbattery.staple!\r\n')}`, 'weak_key', 1],
    ['typed Cyrillic text', `k1:active:${textKey('съешьещёэтихмяг')}`, 'weak_key', 1],
    ['a base64 text as bytes', `k1:active:${textKey(randomBytes(24).toString('base64'))}`, 'weak_key', 1],
    ['a short key padded with zeros', `k1:active:${b64(indexes.map((i) => (i < 26 ? (i * 73 + (i % 5) * 31 + 7) % 251 : 0)))}`, 'weak_key', 1],
    ['a short key padded in front', `k1:active:${b64(indexes.map((i) => (i >= 6 ? (i * 73 + (i % 5) * 31 + 7) % 251 : 9)))}`, 'weak_key', 1],
    ['a period of 17', `k1:active:${b64(indexes.map((i) => ((i % 17) * 73 + (i % 17) ** 3 + 7) % 256))}`, 'weak_key', 1],
    ['a period of 26', `k1:active:${b64(indexes.map((i) => ((i % 26) * 73 + (i % 26) ** 3 + 7) % 256))}`, 'weak_key', 1],
    ['a palindrome', `k1:active:${b64(indexes.map((i) => [12, 200, 7, 91, 33, 250, 64, 145, 18, 77, 222, 101, 5, 168, 49, 130][Math.min(i, 31 - i)] ?? 0))}`, 'weak_key', 1],
    ['sorted bytes', `k1:active:${b64(indexes.map((i) => i * 8 - (i % 3)).sort((p, q) => p - q))}`, 'weak_key', 1],
    ['bytes sorted down', `k1:active:${b64(indexes.map((i) => i * 8 - (i % 3) + 2).sort((p, q) => q - p))}`, 'weak_key', 1],
    ['16-bit counter', `k1:active:${b64(indexes.map((i) => (i % 2 ? i >> 1 : 7)))}`, 'weak_key', 1],
    ['interleaved counters', `k1:active:${b64(indexes.map((i) => (i % 2 ? i * 5 : 200 - i * 3) & 0xff))}`, 'weak_key', 1],
    ['a counter of 64-bit words', `k1:active:${b64(indexes.map((i) => ((i % 8) * 29 + (i >> 3) * 3 + (i % 8) ** 2) & 0xff))}`, 'weak_key', 1],
    ['squares', `k1:active:${b64(indexes.map((i) => (i * i * 5 + i * 3 + 1) % 256))}`, 'weak_key', 1],
    ['typed text', `k1:active:${Buffer.from('Correct-horse_battery.staple!42x').toString('base64')}`, 'weak_key', 1],
  ])('refuses %s', (_name, value, code, entry) => {
    const error = failure(value);
    expect(error.code).toBe(code);
    expect(error.entry).toBe(entry);
  });

  function textKey(text: string): string {
    const bytes = Buffer.from(text);
    return Buffer.concat([bytes, Buffer.from('abcdefghijklmnopqrstuvwxyz').subarray(0, 32 - bytes.length)]).toString('base64');
  }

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
    const views: readonly ((value: object) => string)[] = [
      (value) => JSON.stringify({ value }),
      (value) => format('%s %o %j', value, value, value),
      (value) => inspect(value, { showHidden: true, depth: 20, customInspect: false }),
      (value) => inspect({ nested: [value] }, { showHidden: true, depth: 20 }),
      (value) => inspect(new Error('x', { cause: value })),
      (value) => JSON.stringify(structuredClone({ ...value })),
    ];
    const forms = [bytes, subkey].flatMap((key) => [
      key.toString('base64'), key.toString('hex'), key.toString('hex').replace(/(..)(?=.)/g, '$1 '), [...key].join(','), [...key].join(', '),
    ]);
    const visible = (text: string): boolean => forms.some((form) => text.replace(/\s+/g, ' ').includes(form.slice(0, 24)));
    // Control: the same views do show the bytes of an object that keeps them in a property.
    const leaky = { key: bytes, list: [...bytes], text: bytes.toString('hex') };
    expect(views.map((view) => visible(view(leaky)))).toEqual(views.map(() => true));
    expect(views.map((view) => visible(view(keyring)))).toEqual(views.map(() => false));
    expect(visible(String(keyring))).toBe(false);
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

  // Part of the storage format, computed outside this package: a change makes everything stored earlier unreadable.
  it('known answers of every label', () => {
    const fixed = parseKeyring(`k1:active:${createHash('sha256').update('dozor test fixture').digest('base64')}`);
    const answers: Readonly<Record<(typeof KEY_LABELS)[number], string>> = {
      'dozor/v1/envelope/secret-value': 'd4bd6094a614e38dcb0513210c698c6466205b63248c9b4f613cc8940a778ad2',
      'dozor/v1/envelope/totp-secret': 'd4eae773cae33e1bdf638f16ca60a7e12a875db48e6f220b3c7439536d0e6129',
      'dozor/v1/envelope/heartbeat-token': '8c2f7e82fd45ce1cb1204a45e3526110835c64d015e5bff8068965ff59f0c718',
      'dozor/v1/envelope/invite-token': '25685656cf43cae691e989cc2d1e01fbd7c19d4d99a305ab42f8f4b659d22688',
      'dozor/v1/mac/email-code': 'e831c559314b4753dbd69244986853c543b8bf7f1c1e7e60b21ca211dd569901',
      'dozor/v1/mac/backup-code': '96cba6f60800603a03387d3e53f45970ad9c4120e1f523d4c7becd28e5868acf',
      'dozor/v1/mac/idempotency': 'f35388b1ec3801783205cf81e46f43394c2ee9e1f36ee02169e92eff3d75d689',
      'dozor/v1/mac/telegram-callback': 'a4fba260d6623d451de936dcbe8c14dde844fe9cfac220c9a44f234622afb08c',
      'dozor/v1/mac/telegram-webhook': '720d6fbb9a89e7e3cb356a8a21c687e8b165e475da12cfec3c262202041ded90',
      'dozor/v1/mac/telegram-link': '3d3edaf2b6d3c3ea766170315057037d993ad318ba2d00e99ee5b0a64df797fe',
      'dozor/v1/mac/status-webhook': 'c9240748099c1b8b9f9c25adb37ca2045202e2127ed083d6963728ba47d3ef29',
    };
    for (const label of KEY_LABELS) {
      const bytes = subkeyOf(fixed, 'k1', label)?.export() ?? Buffer.alloc(0);
      expect(createHash('sha256').update(bytes).digest('hex')).toBe(answers[label]);
    }
  });

  it('Keyring.is: only real keyrings', () => {
    expect(Keyring.is(keyring)).toBe(true);
    for (const fake of [undefined, null, 'k1', {}, Object.create(Keyring.prototype), new Proxy(keyring, {})]) expect(Keyring.is(fake)).toBe(false);
  });

  it('a look-alike keyring is refused', () => {
    expect((): unknown => Reflect.apply(subkeyOf, undefined, [{ activeKeyId: 'k1' }, 'k1', KEY_LABELS[0]])).toThrow(TypeError);
  });
});

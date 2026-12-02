// Name/value pairs inside wrappers whose own name is a pair role: the wrapper must not stand between a name and its value.
import { inspect } from 'node:util';
import { describe, expect, it } from 'vitest';
import { redact, redactText } from './index.ts';
import { MAX_TEXT_LENGTH } from './text.ts';

const S = 'Zq7xVwKfT';
const PLAIN = 'plain-first';
const WRAPPERS = [
  'data', 'values', 'value', 'content', 'text', 'v', 'val', 'headerValue', 'fieldValue', 'paramValue', 'stringValue', 'body', 'name', 'key', 'k',
  'header', 'field', 'param', 'parameter', 'property', 'attribute', 'variable',
];
const pairs = [
  { name: 'Accept', value: PLAIN },
  { name: 'X-Api-Key', value: S },
];
/** Value first: the order a serializer of another language may print. */
const reversed = [
  { value: PLAIN, name: 'Accept' },
  { value: S, name: 'X-Api-Key' },
];
const ORDERS = [
  ['name first', pairs],
  ['value first', reversed],
] as const;

type Wrap = (name: string, inner: unknown) => unknown;
const SHAPES: readonly (readonly [string, Wrap])[] = [
  ['list', (name, inner) => ({ [name]: inner })],
  ['object', (name, inner) => ({ [name]: { headers: inner } })],
  ['two deep', (name, inner) => ({ [name]: { [name]: inner } })],
  ['two deep in an object', (name, inner) => ({ [name]: { x: 1, [name]: { headers: inner } } })],
  ['two deep in a list', (name, inner) => ({ [name]: [{ [name]: inner }] })],
  ['three deep', (name, inner) => ({ data: { values: { [name]: inner } } })],
  ['after a plain pair', (name, inner) => ({ name: 'host', value: 'db', [`${name}`]: name === 'name' || name === 'value' ? 'x' : inner, tail: { [name]: inner } })],
];

const NOTATIONS: readonly (readonly [string, (value: unknown) => string])[] = [
  ['JSON', (value) => JSON.stringify(value)],
  ['indented JSON', (value) => JSON.stringify(value, null, 2)],
  ['JSON after text', (value) => `response payload: ${JSON.stringify(value)}`],
  ['JSON after an assignment', (value) => `payload=${JSON.stringify(value)}`],
  ['inspect', (value) => inspect(value, { depth: 20, breakLength: Infinity })],
  ['inspect in lines', (value) => inspect(value, { depth: 20, breakLength: 20 })],
  ['JSON in JSON', (value) => JSON.stringify({ payload: JSON.stringify(value) })],
  ['JSON in JSON in JSON', (value) => JSON.stringify({ body: JSON.stringify({ json: JSON.stringify(value) }) })],
  ['JSON in a quoted value', (value) => `body payload='${JSON.stringify(value)}' done`],
];

describe('wrappers', () => {
  for (const [notation, print] of NOTATIONS) {
    for (const [shape, wrap] of SHAPES) {
      for (const [order, list] of ORDERS) {
        it(`${notation}, ${shape}, ${order}: every wrapper name`, () => {
          const leaking = WRAPPERS.filter((name) => redactText(print(wrap(name, list))).includes(S));
          expect(leaking).toEqual([]);
          // Control: the text did contain the secret.
          expect(WRAPPERS.every((name) => print(wrap(name, list)).includes(S))).toBe(true);
        });
      }
    }
  }

  // The secret is not hidden by a blanket over the whole container: the plain pair of the same list stays.
  it('in JSON and inspect the plain pair stays readable', () => {
    const visible = NOTATIONS.slice(0, 2).concat(NOTATIONS.slice(4, 6));
    for (const [, print] of visible) {
      for (const [, list] of ORDERS) {
        const hidden = WRAPPERS.filter((name) => !redactText(print({ [name]: list })).includes(PLAIN));
        expect(hidden).toEqual([]);
      }
    }
  });

  it('the pairs of the review', () => {
    for (const text of [
      `{"data":{"headers":[{"name":"Accept","value":"x"},{"name":"X-Api-Key","value":"${S}"}]}}`,
      `response data: {"headers":[{"name":"Accept","value":"x"},{"name":"X-Api-Key","value":"${S}"}]}`,
      `{"values":[{"name":"HOST","value":"h"},{"name":"DB_PASSWORD","value":"${S}"}]}`,
      `{"data":"{\\"headers\\":[{\\"name\\":\\"Accept\\",\\"value\\":\\"x\\"},{\\"name\\":\\"X-Api-Key\\",\\"value\\":\\"${S}\\"}]}"}`,
    ]) {
      expect(redactText(text).includes(S)).toBe(false);
    }
  });

  it('value first, other names between, other key spellings, YAML', () => {
    for (const text of [
      `{"data":[{"value":"${PLAIN}","name":"Accept"},{"value":"${S}","name":"X-Api-Key"}]}`,
      `{"data":{"name":"X-Api-Key","in":{"key":"x"},"value":"${S}"}}`,
      `{"value":"${S}","meta":{"key":"x"},"name":"password"}`,
      `{"values":[{"k":"Accept","v":"x"},{"k":"Authorization","v":"${S}"}]}`,
      `{"name":"token","values":["${S}"]}`,
      `{"values":["${S}"],"name":"token"}`,
      `{"name":"token","data":{"a":"${S}"}}`,
      `data:\n  - name: HOST\n    value: h\n  - name: DB_PASSWORD\n    value: ${S}`,
      `value: |\n  name: password\n  value: ${S}`,
      `text="name=host value=h name=password value=${S}"`,
      `{"data":{"list":[{"name":"code","value":"${S}"}]}}`,
      `{"data":[{"value":"h-1","name":"host"},{"value":"${S}${S}","name":"code"}]}`,
    ]) {
      expect(redactText(text).includes(S)).toBe(false);
    }
  });

  it('exactly the names around a value count', () => {
    const far = 'x'.repeat(700);
    for (const text of [
      // Another name between the name and its value.
      `{"name":"X-Api-Key","in":{"key":"x"},"value":"${S}"}`,
      // Two values of one name.
      `{"name":"token","value":"a","content":"${S}"}`,
      // A quoted container between a value and its name does not count as the value of the name.
      `{"name":"X-Api-Key","in":{"key":"x"},"data":"{\\"name\\":\\"a\\"}","value":"${S}"}`,
      `{"value":"${S}","data":"{\\"name\\":\\"a\\"}","name":"password"}`,
      // Only the judgement by all names inside finds these: the name is far from everything.
      `{"data":{"x":"${S}","y":"${far}","name":"password"}}`,
      `{"data":"{\\"x\\":\\"${S}\\",\\"y\\":\\"${far}\\",\\"name\\":\\"password\\"}"}`,
    ]) {
      expect(redactText(text).includes(S)).toBe(false);
    }
  });

  it('structured values', () => {
    for (const [, wrap] of SHAPES) for (const name of WRAPPERS) expect(JSON.stringify(redact(wrap(name, pairs))).includes(S)).toBe(false);
  });

  it('pairs without a sensitive name stay readable in every wrapper', () => {
    const plain = [{ name: 'Accept', value: PLAIN }, { name: 'Host', value: 'db-1' }, { name: 'code', value: 'not_found' }];
    for (const name of WRAPPERS) for (const [, wrap] of SHAPES) {
      const text = JSON.stringify(wrap(name, plain));
      expect(redactText(text)).toBe(text);
    }
  });

  it('what stands around the value stays', () => {
    expect(redactText(`id 7 data: [{"name":"token","value":"${S}"}]`)).toBe('id 7 data: [{"name":"token","value":"[redacted]"}]');
  });
});

describe('text that was cut', () => {
  it('a value whose name may have been cut off is hidden', () => {
    const filler = 'word '.repeat(Math.floor((MAX_TEXT_LENGTH - 60) / 5));
    const text = `${filler}{"value":"${S}", "type": "x", "enabled": true, "x": 1, "name":"password"}`;
    expect(text.length).toBeGreaterThan(MAX_TEXT_LENGTH);
    const out = redactText(text);
    expect(out.includes(S)).toBe(false);
    expect(out.startsWith('word word')).toBe(true);
  });

  it('a structure at the beginning of a cut text stays', () => {
    const out = redactText(`data: {"a": 1, "b": "x"} ${'word '.repeat(MAX_TEXT_LENGTH / 5)}`);
    expect(out.startsWith('data: {"a": 1, "b": "x"} word')).toBe(true);
    expect(out.endsWith('[truncated]')).toBe(true);
  });
});

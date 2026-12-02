// Differential test against the frozen redaction of 55a9d33 (./reference): the new code must hide every secret value the old one
// hid. Every value carries its own marker, so a failure names the case without showing anything secret-like.
import { inspect } from 'node:util';
import { describe, expect, it } from 'vitest';
import { redact, redactText } from './index.ts';
import { redact as oldRedact } from './reference/deep.ts';
import { redactText as oldRedactText } from './reference/text.ts';

interface Pair {
  readonly name: string;
  readonly marker: string;
  readonly secret: boolean;
}

const SECRET_NAMES = ['password', 'X-Api-Key', 'email'];
const PLAIN_NAMES = ['Accept', 'host', 'region'];
const KEYS: readonly (readonly [string, string])[] = [
  ['name', 'value'], ['k', 'v'], ['header', 'value'], ['field', 'data'], ['name', 'values'],
];
const WRAPPERS = ['', 'data', 'values', 'text', 'headers', 'name'];
const ORDERS = [
  'name first', 'value first', 'name first, other key between', 'value first, other key between', 'name first, other value between',
  'value first, other value between',
] as const;

let counter = 0;
function marker(secret: boolean): string {
  counter += 1;
  return `${secret ? 'Sx' : 'Px'}${counter.toString(36)}Qv`;
}

/** Plain pair first, secret pair first, a secret pair alone. */
function pairSets(): Pair[][] {
  return SECRET_NAMES.flatMap((name, i) => {
    const plain = PLAIN_NAMES[i % PLAIN_NAMES.length] ?? 'host';
    const make = (pairName: string, secret: boolean): Pair => ({ name: pairName, marker: marker(secret), secret });
    return [[make(plain, false), make(name, true)], [make(name, true), make(plain, false)], [make(name, true)]];
  });
}

function entry(pair: Pair, keys: readonly [string, string], order: (typeof ORDERS)[number]): Record<string, unknown> {
  const [nameKey, valueKey] = keys;
  const value = valueKey === 'values' ? [pair.marker] : pair.marker;
  // Another value of a pair role between the two (`text`) is what made 810b196 judge the wrong value.
  const between = order.endsWith('key between') ? { type: 'string' } : order.endsWith('value between') ? { text: 'note' } : {};
  return order.startsWith('name') ? { [nameKey]: pair.name, ...between, [valueKey]: value } : { [valueKey]: value, ...between, [nameKey]: pair.name };
}

function wrap(wrapper: string, list: Record<string, unknown>[]): unknown {
  return wrapper === '' ? list : { [wrapper]: list };
}

type Notation = (wrapper: string, list: Record<string, unknown>[]) => string;

const flat = (item: Record<string, unknown>, sep: string): string =>
  Object.entries(item)
    .map(([key, value]) => `${key}${sep}${Array.isArray(value) ? value.join(',') : String(value)}`)
    .join(' ');

const NOTATIONS: readonly (readonly [string, Notation])[] = [
  ['JSON', (w, list) => JSON.stringify(wrap(w, list))],
  ['indented JSON', (w, list) => JSON.stringify(wrap(w, list), null, 2)],
  ['inspect', (w, list) => inspect(wrap(w, list), { depth: 10, breakLength: Infinity })],
  ['inspect in lines', (w, list) => inspect(wrap(w, list), { depth: 10, breakLength: 30 })],
  ['JSON in JSON', (w, list) => JSON.stringify({ payload: JSON.stringify(wrap(w, list)) })],
  ['logfmt', (w, list) => `${w === '' ? '' : `${w}: `}${list.map((item) => flat(item, '=')).join(' ')}`],
  ['YAML', (w, list) => [w === '' ? 'items:' : `${w}:`, ...list.map((item) => `  - ${flat(item, ': ').split(' ').join('\n    ')}`)].join('\n')],
  ['XML', (w, list) => {
    const items = list.map((item) => `<item>${Object.entries(item).map(([k, v]) => `<${k}>${Array.isArray(v) ? v.join(',') : String(v)}</${k}>`).join('')}</item>`);
    return w === '' ? items.join('') : `<${w}>${items.join('')}</${w}>`;
  }],
];

function corpus(): { text: string; structured: unknown; secrets: string[]; title: string }[] {
  const cases = [];
  for (const pairs of pairSets()) {
    for (const keys of KEYS) {
      for (const order of ORDERS) {
        const list = pairs.map((pair) => entry(pair, keys, order));
        const secrets = pairs.filter((pair) => pair.secret).map((pair) => pair.marker);
        for (const wrapper of WRAPPERS) {
          for (const [notation, print] of NOTATIONS) {
            const title = `${notation} | ${wrapper || '-'} | ${keys.join('/')} | ${order} | ${pairs.map((pair) => (pair.secret ? 'S' : 'P')).join('')}`;
            cases.push({ text: print(wrapper, list), structured: wrap(wrapper, list), secrets, title });
          }
        }
      }
    }
  }
  return cases;
}

/** Outputs computed once: the corpus is large. */
const cases = corpus().map((item) => ({
  ...item,
  oldText: oldRedactText(item.text),
  newText: redactText(item.text),
  oldStructured: JSON.stringify(oldRedact(item.structured)),
  newStructured: JSON.stringify(redact(item.structured)),
}));

describe('differential against 55a9d33', () => {

  it('the corpus is large and the old code hides most of it', () => {
    expect(cases.length).toBeGreaterThan(5000);
    expect(cases.length).toBeLessThan(14_000);
    const hiddenByOld = cases.filter((item) => item.secrets.every((secret) => !item.oldText.includes(secret))).length;
    expect(hiddenByOld / cases.length).toBeGreaterThan(0.5);
  });

  it('text: nothing the old redaction hid is shown', () => {
    const regressions = cases.filter((item) => {
      const before = item.oldText;
      const after = item.newText;
      return item.secrets.some((secret) => !before.includes(secret) && after.includes(secret));
    });
    expect(regressions.map((item) => item.title).slice(0, 20)).toEqual([]);
  });

  it('structured values: nothing the old redaction hid is shown', () => {
    const regressions = cases.filter((item) => {
      const before = item.oldStructured;
      const after = item.newStructured;
      return item.secrets.some((secret) => !before.includes(secret) && after.includes(secret));
    });
    expect(regressions.map((item) => item.title).slice(0, 20)).toEqual([]);
  });

  describe('bound parameters of queries', () => {
    // Strings that end a list or a string too early when the end is searched for without the brackets of the text.
    const TRICKY = ['a]', 'b"c', 'd\\', "e'f", 'g[h]', '])}', 'x'.repeat(70)];
    const NAMES = ['params', 'parameters', 'bindings', 'bind', 'replacements'];
    const SQL = 'insert into t values ($1, $2, $3)';
    const NOTATIONS: readonly (readonly [string, (name: string, list: string[], container: object) => string])[] = [
      ['JSON', (_name, _list, container) => JSON.stringify(container)],
      ['indented JSON', (_name, _list, container) => JSON.stringify(container, null, 2)],
      ['inspect', (_name, _list, container) => inspect(container, { breakLength: Infinity })],
      ['inspect in lines', (_name, _list, container) => inspect(container, { breakLength: 30 })],
      ['log line', (name, list) => `${SQL}\n${name}: ${JSON.stringify(list)}`],
      ['log lines', (name, list) => `${SQL}\n${name}: ${JSON.stringify(list, null, 1)}`],
    ];
    const parameterCases = NAMES.flatMap((name) =>
      TRICKY.flatMap((tricky) => {
        const lists = [[tricky, marker(true)], [marker(true), tricky], [tricky, 'y'.repeat(70), marker(true)]];
        return lists.flatMap((list) => {
          const containers = [
            { name: 'SequelizeDatabaseError', message: 'x', sql: SQL, [name]: list },
            { [name]: list },
          ];
          return containers.flatMap((container) =>
            NOTATIONS.map(([notation, print]) => {
              const text = print(name, list, container);
              const secrets = list.filter((item) => item.startsWith('Sx'));
              return { title: `${notation} | ${name} | ${JSON.stringify(list[0]).slice(0, 12)}`, text, container, secrets, oldText: oldRedactText(text), newText: redactText(text) };
            }),
          );
        });
      }),
    );

    it('the corpus has the cases of the review', () => {
      expect(parameterCases.length).toBeGreaterThan(1000);
      expect(parameterCases.some((item) => item.text.includes("'a]'") && item.text.includes('\n'))).toBe(true);
    });

    it('text: nothing the old redaction hid is shown', () => {
      const regressions = parameterCases.filter((item) => item.secrets.some((secret) => !item.oldText.includes(secret) && item.newText.includes(secret)));
      expect(regressions.map((item) => item.title).slice(0, 20)).toEqual([]);
    });

    it('structured values: nothing the old redaction hid is shown', () => {
      const regressions = parameterCases.filter((item) => {
        const before = JSON.stringify(oldRedact(item.container));
        const after = JSON.stringify(redact(item.container));
        return item.secrets.some((secret) => !before.includes(secret) && after.includes(secret));
      });
      expect(regressions.map((item) => item.title).slice(0, 20)).toEqual([]);
    });

    it('every bound value is hidden, in text and as a structure', () => {
      const shown = parameterCases.filter((item) => item.secrets.some((secret) => item.newText.includes(secret) || JSON.stringify(redact(item.container)).includes(secret)));
      expect(shown.map((item) => item.title).slice(0, 20)).toEqual([]);
    });
  });

  // Not only no regression: in the notations with brackets every secret of the corpus is hidden.
  it('JSON, inspect and JSON in JSON hide every secret value', () => {
    const strict = new Set(['JSON', 'indented JSON', 'inspect', 'inspect in lines', 'JSON in JSON']);
    const shown = cases.filter((item) => strict.has(item.title.split(' | ')[0] ?? '') && item.secrets.some((secret) => item.newText.includes(secret)));
    expect(shown.map((item) => item.title).slice(0, 20)).toEqual([]);
  });

  it('every notation hides every secret value', () => {
    const shown = cases.filter((item) => item.secrets.some((secret) => item.newText.includes(secret)));
    expect(shown.map((item) => item.title).slice(0, 20)).toEqual([]);
  });
});

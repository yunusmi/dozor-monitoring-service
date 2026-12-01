import { describe, expect, it } from 'vitest';
import { LIMITS, beginsLikeScrape, parseExposition, parseValue } from './exposition.ts';
import { CheckFailure } from './shared/failure.ts';

const parse = (text: string, ...wanted: string[]) => parseExposition(Buffer.from(text), new Set(wanted.length > 0 ? wanted : ['m']));
const values = (text: string): number[] => (parse(text).get('m') ?? []).map((s) => s.value);
const refused = (text: string | Buffer): [string, unknown] => {
  try {
    parseExposition(Buffer.from(text), new Set(['m']));
  } catch (error) {
    if (error instanceof CheckFailure) return [error.code, error.params.what];
    throw error;
  }
  return ['accepted', null];
};

describe('values', () => {
  it.each([
    ['0', 0],
    ['-0.5', -0.5],
    ['+1', 1],
    ['.5', 0.5],
    ['5.', 5],
    ['1.5e+09', 1.5e9],
    ['1E-3', 0.001],
    ['+Inf', Infinity],
    ['-Inf', -Infinity],
    ['inf', Infinity],
    ['NaN', NaN],
  ])('%s', (token, value) => expect(parseValue(token)).toBe(value));

  it.each(['', 'x', '1x', '0x10', '1_000', '1e', '--1', '1e999', '-1e999', 'Infinit', '+NaN', '1,5', '1e1e1', '9'.repeat(401)])('%s is refused', (token) =>
    expect(parseValue(token)).toBeNull(),
  );
});

describe('lines', () => {
  it('reads values, timestamps, blanks, comments and empty lines', () => {
    expect(values('# HELP m x\n\n  \t\nm 1\nm\t2 1700000000000\n m{ a = "b" , } 3 -1 \nm{}4\n')).toEqual([1, 2, 3, 4]);
  });

  it('unescapes label values and keeps every other character', () => {
    const [sample] = parse('m{p="a\\\\b\\"c\\nd",q="{},= é\t"} 1\n').get('m') ?? [];
    expect([...(sample?.labels ?? [])]).toEqual([
      ['p', 'a\\b"c\nd'],
      ['q', '{},= é\t'],
    ]);
  });

  it('keeps only the wanted metrics, names are compared as a whole', () => {
    const found = parse('m 1\nm_total 2\nn:m 3\n:r 4\n', 'm', 'n:m', ':r');
    expect([...found].map(([k, v]) => [k, v.map((s) => s.value)])).toEqual([
      ['m', [1]],
      ['n:m', [3]],
      [':r', [4]],
    ]);
  });

  it('keeps duplicate series for the caller to judge', () => expect(values('m 1\nm 2\n')).toEqual([1, 2]));
  it('a name of Object.prototype is a name like any other', () =>
    expect(parse('__proto__ 1\nconstructor{__proto__="x"} 2\n', '__proto__', 'constructor').size).toBe(2));

  it.each([
    ['no final newline', 'm 1', 'truncated'],
    ['empty', '', 'truncated'],
    ['a cut number', 'm 98.', 'truncated'],
    ['a page of HTML', '<html>\n', 'name'],
    ['a digit first', '1m 1\n', 'name'],
    ['no value', 'm\n', 'value'],
    ['carriage returns', 'm 1\r\n', 'value'],
    ['an unclosed label', 'm{a="b 1\n', 'label'],
    ['an unclosed list', 'm{a="b"\n', 'label'],
    ['no comma', 'm{a="b" c="d"} 1\n', 'label'],
    ['two commas', 'm{a="b",,} 1\n', 'name'],
    ['a label without quotes', 'm{a=b} 1\n', 'label'],
    ['a label without a value', 'm{a} 1\n', 'label'],
    ['a label name with a colon', 'm{a:b="c"} 1\n', 'label'],
    ['the same label twice', 'm{a="1",a="2"} 1\n', 'label'],
    ['an unknown escape', 'm{a="\\t"} 1\n', 'escape'],
    ['an escape at the end', 'm{a="\\\n', 'escape'],
    ['a fractional timestamp', 'm 1 1.5\n', 'timestamp'],
    ['a third column', 'm 1 2 3\n', 'line'],
    ['an OpenMetrics exemplar', 'm 1 # {a="b"} 1\n', 'timestamp'],
    ['a broken line of another metric', 'm 1\nother x\n', 'value'],
    ['a byte order mark', '﻿m 1\n', 'name'],
  ])('%s is refused', (_name, text, what) => expect(refused(text)).toEqual(['bad_response', what]));

  it('invalid UTF-8 is refused', () => expect(refused(Buffer.from([0x6d, 0x20, 0x31, 0x0a, 0x23, 0xff, 0x0a]))).toEqual(['bad_response', 'encoding']));
});

describe('limits (exactly at the limit is accepted)', () => {
  const labels = (n: number): string => `m{${Array.from({ length: n }, (_v, i) => `l${i}="x"`).join(',')}} 1\n`;
  it('labels', () => {
    expect(refused(labels(LIMITS.labels))[0]).toBe('accepted');
    expect(refused(labels(LIMITS.labels + 1))).toEqual(['bad_response', 'labels']);
  });
  it('length of a label value', () => {
    expect(refused(`m{a="${'x'.repeat(LIMITS.labelValue)}"} 1\n`)[0]).toBe('accepted');
    expect(refused(`m{a="${'x'.repeat(LIMITS.labelValue + 1)}"} 1\n`)).toEqual(['bad_response', 'label']);
  });
  it('samples', () => {
    expect(refused('m 1\n'.repeat(LIMITS.samples))[0]).toBe('accepted');
    expect(refused('m 1\n'.repeat(LIMITS.samples + 1))).toEqual(['too_large', 'samples']);
  });
  it('lines', () => {
    expect(refused('\n'.repeat(LIMITS.lines))[0]).toBe('accepted');
    // Only behind a wanted metric it is the right page that is too long.
    expect(refused(`m 1\n${'\n'.repeat(LIMITS.lines)}`)).toEqual(['too_large', 'lines']);
    expect(refused('\n'.repeat(LIMITS.lines + 1))).toEqual(['bad_response', 'lines']);
  });
  it('length of a line', () => {
    expect(refused(`#${'a'.repeat(LIMITS.lineLength - 1)}\n`)[0]).toBe('accepted');
    expect(refused(`#${'a'.repeat(LIMITS.lineLength)}\n`)).toEqual(['bad_response', 'line']);
  });
  it.each([
    ['a page of a node', 'go_x 1\nnode_boot_time_seconds 1\nnode_cpu_seco', true],
    ['a page of something else', 'go_x 1\nup 1\n', false],
    ['HTML', '<html>\n<body>\n', false],
    ['a broken line behind good ones', 'node_x 1\n<p>\n', false],
    ['only the cut line is of a node', 'go_x 1\nnode_x 1', false],
    ['nothing', '', false],
    ['one long line', 'a'.repeat(100_000), false],
  ])('%s: whether it begins like the answer that was asked for', (_name, text, expected) => expect(beginsLikeScrape(Buffer.from(text))).toBe(expected));
  it('length of a name', () => {
    expect(refused(`${'a'.repeat(LIMITS.nameLength)} 1\n`)[0]).toBe('accepted');
    expect(refused(`${'a'.repeat(LIMITS.nameLength + 1)} 1\n`)).toEqual(['bad_response', 'name']);
  });
});

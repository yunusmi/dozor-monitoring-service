import { describe, expect, it } from 'vitest';
import { field, FormatError, isRecord, parseExport, scanJson } from './json.ts';
import { FILE_LIMITS, type ParseLimits } from './limits.ts';

const problemOf = (text: string, limits: ParseLimits = FILE_LIMITS): string => {
  try {
    parseExport(text, limits);
    return 'ok';
  } catch (error) {
    if (error instanceof FormatError) return error.problem;
    throw error;
  }
};

describe('the bounded reader of an export', () => {
  it('reads plain JSON, an array and a BOM in front', () => {
    expect(parseExport('{"a":[1,"x",true,null]}', FILE_LIMITS)).toEqual({ a: [1, 'x', true, null] });
    expect(parseExport('﻿ [ {"b": 2} ]', FILE_LIMITS)).toEqual([{ b: 2 }]);
  });

  it('refuses what is not JSON, and YAML with its own reason, never quoting the input', () => {
    expect(problemOf('')).toBe('not_json');
    expect(problemOf('   ')).toBe('not_json');
    expect(problemOf('{"a": SECRET-TEXT}')).toBe('not_json');
    expect(problemOf('groups:\n  - name: x')).toBe('yaml');
    expect(problemOf('"just a string"')).toBe('yaml');
    try {
      parseExport('{"a": SECRET-TEXT}', FILE_LIMITS);
    } catch (error) {
      expect(error instanceof Error ? error.message : '').not.toContain('SECRET');
    }
  });

  it('bounds length, depth, values, string length and number-like strings before parsing', () => {
    const small: ParseLimits = { maxChars: 100, maxDepth: 3, maxValues: 10, maxStringChars: 5, maxNumericStrings: 2 };
    expect(problemOf('{"a":"' + 'x'.repeat(200) + '"}', small)).toBe('too_large');
    expect(problemOf('[[[1]]]', small)).toBe('ok');
    expect(problemOf('[[[[1]]]]', small)).toBe('too_deep');
    expect(problemOf('[1,2,3,4,5,6,7,8,9,10,11]', small)).toBe('too_many_values');
    expect(problemOf('["abcdef"]', small)).toBe('string_too_long');
    expect(problemOf('["1","2","3"]', small)).toBe('numeric_strings');
    // escapes are decoded before the number test, and an escaped quote does not end a string
    expect(problemOf('["\\u0031","2","\\u0033"]', { ...small, maxStringChars: 10 })).toBe('numeric_strings');
    expect(scanJson('["a\\"[[[[[[["]', { ...small, maxStringChars: 20 })).toBeNull();
    // exactly at the limits
    expect(problemOf('["12345"]', small)).toBe('ok');
    expect(problemOf('["1","2"]', small)).toBe('ok');
  });

  it('a deep or huge file of the default limits is refused in linear time', () => {
    const deep = '['.repeat(100_000) + ']'.repeat(100_000);
    const start = Date.now();
    expect(problemOf(deep)).toBe('too_deep');
    expect(problemOf(`[${'0,'.repeat(300_000)}0]`)).toBe('too_many_values');
    expect(problemOf('x'.repeat(FILE_LIMITS.maxChars + 1))).toBe('too_large');
    expect(Date.now() - start).toBeLessThan(2_000);
  });

  it('copies own data only: prototype keys are dropped and nothing reaches Object.prototype', () => {
    const value = parseExport('{"__proto__":{"polluted":1},"constructor":{"prototype":{"x":1}},"ok":{"__proto__":2,"v":1}}', FILE_LIMITS);
    expect(isRecord(value)).toBe(true);
    if (!isRecord(value)) return;
    expect(Object.keys(value)).toEqual(['ok']);
    expect(({} as Record<string, unknown>)['polluted']).toBeUndefined();
    const ok = field(value, 'ok');
    expect(isRecord(ok) ? Object.keys(ok) : null).toEqual(['v']);
    // inherited names are not fields
    expect(field(value, 'toString')).toBeUndefined();
    expect(field(value, 'hasOwnProperty')).toBeUndefined();
  });
});

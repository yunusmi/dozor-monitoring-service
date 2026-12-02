import { describe, expect, it } from 'vitest';
import { safeNextPath } from './guards';

const ORIGIN = 'https://app.dozor.test';
const TAB = String.fromCharCode(9);
const LF = String.fromCharCode(10);
const CR = String.fromCharCode(13);
const NUL = String.fromCharCode(0);
const DEL = String.fromCharCode(127);
const BS = String.fromCharCode(92);

// I7: browsers remove tab, LF and CR from URLs, so "/", TAB, "/evil.test" is "//evil.test" to them (protocol-relative: another site).
// The inputs are built from character codes here, in a test file, never typed on a command line.
const REJECTED: Array<[string, unknown]> = [
  ['not a string: undefined', undefined],
  ['not a string: null', null],
  ['not a string: a number', 5],
  ['not a string: an array', ['/a']],
  ['empty', ''],
  ['no leading slash', 'incidents'],
  ['a scheme', 'https://evil.test/x'],
  ['a javascript url', 'javascript:alert(1)'],
  ['a data url', 'data:text/html,x'],
  ['protocol-relative', '//evil.test'],
  ['protocol-relative with a path', '//evil.test/a?b=c'],
  ['slash, backslash', '/' + BS + 'evil.test'],
  ['slash, tab, slash', '/' + TAB + '/evil.test'],
  ['slash, LF, slash', '/' + LF + '/evil.test'],
  ['slash, CR, slash', '/' + CR + '/evil.test'],
  ['slash, tab, backslash', '/' + TAB + BS + 'evil.test'],
  ['tab in the middle of a path', '/a' + TAB + 'b'],
  ['LF at the end', '/a' + LF],
  ['a NUL byte', '/a' + NUL + 'b'],
  ['DEL', '/a' + DEL],
  ['a backslash deep inside', '/a/b' + BS + 'c'],
  ['dot segments that end as protocol-relative', '/.//evil.test'],
  ['dot segments, longer', '/a/..//evil.test'],
  ['dot segments with a query', '/./' + '/evil.test?x=1'],
  ['too long', '/' + 'a'.repeat(2001)],
];

const ACCEPTED: Array<[string, string, string]> = [
  ['the start page', '/', '/'],
  ['a plain path', '/incidents', '/incidents'],
  ['a path with a query and a hash', '/incidents?tab=open&x=1#top', '/incidents?tab=open&x=1#top'],
  ['an entity page', '/incidents/INC-142', '/incidents/INC-142'],
  ['an encoded slash stays encoded', '/a%2Fb', '/a%2Fb'],
  ['an encoded backslash stays encoded (it is not a backslash)', '/a%5Cb', '/a%5Cb'],
  ['dot segments that stay inside', '/a/../b', '/b'],
  ['a colon in the path is not a scheme', '/a:b', '/a:b'],
  ['a long but allowed address', '/' + 'a'.repeat(1999), '/' + 'a'.repeat(1999)],
  ['non-ASCII letters', '/инциденты', '/%D0%B8%D0%BD%D1%86%D0%B8%D0%B4%D0%B5%D0%BD%D1%82%D1%8B'],
];

describe('safeNextPath', () => {
  it.each(REJECTED)('rejects %s', (_name, value) => {
    expect(safeNextPath(value, ORIGIN)).toBeNull();
  });

  it.each(ACCEPTED)('accepts %s and returns path + search + hash resolved against the own origin', (_name, value, expected) => {
    expect(safeNextPath(value, ORIGIN)).toBe(expected);
  });

  it('whatever it returns starts with exactly one slash and never carries a scheme or a host', () => {
    const samples = [...REJECTED.map(([, v]) => v), ...ACCEPTED.map(([, v]) => v), '/%0d%0a//x', '/?//x', '/#//x'];
    for (const value of samples) {
      const out = safeNextPath(value, ORIGIN);
      if (out === null) continue;
      expect(out.startsWith('/') && !out.startsWith('//'), String(value)).toBe(true);
      expect(new URL(out, ORIGIN).origin, String(value)).toBe(ORIGIN);
    }
  });

  it('the origin is the one passed in, so a return address built for another origin is refused', () => {
    expect(safeNextPath('/x', 'http://localhost:3000')).toBe('/x');
    expect(safeNextPath('http://localhost:3000/x', 'http://localhost:3000')).toBeNull();
  });
});

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, readdirSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import {
  dropZeroWidth, encodeInvisible, hasControlCharacters, hasInvisibleCharacters, hasInvisibleOutsideEmoji, stripInvisible, trimSpaces,
} from './text.ts';

const cp = (n: number): string => String.fromCodePoint(n);
const hex = (n: number): string => `U+${n.toString(16).toUpperCase().padStart(4, '0')}`;

const CONTROL = [0x00, 0x09, 0x0a, 0x0d, 0x1f, 0x7f, 0x80, 0x85, 0x9f];
const SEPARATORS = [0xa0, 0x1680, 0x2000, 0x2003, 0x200a, 0x2028, 0x2029, 0x202f, 0x205f, 0x3000, 0x2800];
const ZERO_WIDTH = [0x600, 0xfff9, 0xad, 0x034f, 0x061c, 0x115f, 0x180e, 0x200b, 0x200d, 0x200f, 0x202a, 0x202e, 0x2060, 0x2066, 0x3164, 0xfe0f, 0xfeff, 0xffa0, 0xe0020, 0xe01ef];
const VISIBLE = [0x20, 0x21, 0x41, 0x7e, 0xa1, 0xe9, 0x301, 0x430, 0x2014, 0x3042, 0x1f600, 0xfffd];

test('N6: one rule for control, format, separator and blank characters; the plain space is allowed', () => {
  for (const c of [...CONTROL, ...SEPARATORS, ...ZERO_WIDTH, 0xd800, 0xdfff]) {
    for (const s of [cp(c), `a${cp(c)}`, `${cp(c)}a`, `a${cp(c)}b`]) assert.equal(hasInvisibleCharacters(s), true, hex(c));
    assert.equal(stripInvisible(`a ${cp(c)}b${cp(c)}`), 'a b', hex(c));
  }
  for (const c of VISIBLE) {
    assert.equal(hasInvisibleCharacters(`a${cp(c)}b`), false, hex(c));
    assert.equal(stripInvisible(`a${cp(c)}b`), `a${cp(c)}b`, hex(c));
  }
  assert.equal(hasInvisibleCharacters(''), false);
});

const VS = cp(0xfe0f);
const ZWJ = cp(0x200d);
const EMOJI = {
  heart: cp(0x2764) + VS,
  gear: cp(0x2699) + VS,
  rocket: cp(0x1f680),
  wave: cp(0x1f44b) + cp(0x1f3fd),
  family: [0x1f468, 0x1f469, 0x1f467].map(cp).join(ZWJ),
  burning: cp(0x2764) + VS + ZWJ + cp(0x1f525),
  coder: cp(0x1f469) + cp(0x1f3fd) + ZWJ + cp(0x1f4bb),
  flag: cp(0x1f1f7) + cp(0x1f1fa),
};

test('names: a joiner and a variation selector are fine inside an emoji and nowhere else', () => {
  for (const [name, emoji] of Object.entries(EMOJI)) {
    for (const s of [emoji, `${emoji} prod`, `pr${emoji}od`, `${emoji}${emoji}`, `prod ${emoji}`]) assert.equal(hasInvisibleOutsideEmoji(s), false, name);
  }
  for (const s of [
    VS, ZWJ, `a${VS}`, `a${ZWJ}b`, `${VS}${cp(0x2764)}`, `${ZWJ}${EMOJI.rocket}`, `${EMOJI.rocket}${ZWJ}`, `${EMOJI.rocket}${ZWJ}a`, `${EMOJI.heart}${VS}`,
    `${EMOJI.rocket}${ZWJ}${ZWJ}${EMOJI.rocket}`, `${EMOJI.rocket} ${ZWJ}${EMOJI.rocket}`, `1${VS}${cp(0x20e3)}`, `${EMOJI.heart}${cp(0x200b)}`, `${EMOJI.rocket}${cp(0xa0)}`,
    // Halves of a surrogate pair around an emoji do not become a letter.
    `${cp(0xd800)}${EMOJI.rocket}${cp(0xdc00)}`,
    `${cp(0x1f3f4)}${cp(0xe0067)}${cp(0xe007f)}`,
  ]) {
    assert.equal(hasInvisibleOutsideEmoji(s), true, JSON.stringify(s));
  }
  for (const c of [...CONTROL, ...SEPARATORS, ...ZERO_WIDTH, 0xd800]) assert.equal(hasInvisibleOutsideEmoji(`a${cp(c)}b`), true, hex(c));
  for (const c of VISIBLE) assert.equal(hasInvisibleOutsideEmoji(`a${cp(c)}b`), false, hex(c));
});

test('T7: unassigned code points are refused, also those that already count as pictographs', () => {
  const unassigned = [0x378, 0x2e5e, 0xffff, 0x1fffd, 0x1f8ff, 0x1faff, 0x10fffe].filter((c) => /\p{Cn}/u.test(cp(c)));
  assert.ok(unassigned.includes(0x1fffd) && unassigned.length >= 4);
  for (const c of unassigned) {
    for (const s of [cp(c), `a${cp(c)}`, `${EMOJI.rocket}${ZWJ}${cp(c)}`, `${cp(c)}${ZWJ}${EMOJI.rocket}`, `${cp(c)}${VS}`]) {
      assert.equal(hasInvisibleOutsideEmoji(s), true, hex(c));
      assert.equal(hasInvisibleCharacters(s), true, hex(c));
    }
  }
});

test('control characters are told apart from the other invisible ones', () => {
  for (const c of CONTROL) assert.equal(hasControlCharacters(`a${cp(c)}b`), true, hex(c));
  for (const c of [...SEPARATORS, ...ZERO_WIDTH, ...VISIBLE]) assert.equal(hasControlCharacters(`a${cp(c)}b`), false, hex(c));
});

test('trimSpaces removes plain spaces only and hides nothing', () => {
  assert.equal(trimSpaces('  a b  '), 'a b');
  assert.equal(trimSpaces('   '), '');
  for (const c of [...CONTROL, ...SEPARATORS, ...ZERO_WIDTH]) {
    for (const s of [` ${cp(c)}a `, ` a${cp(c)} `, cp(c)]) assert.equal(trimSpaces(s), s, hex(c));
  }
});

test('zero-width characters are dropped, separators and letters stay', () => {
  for (const c of ZERO_WIDTH) assert.equal(dropZeroWidth(`a${cp(c)}b${cp(c)}`), 'ab', hex(c));
  for (const c of [...SEPARATORS, ...VISIBLE]) assert.equal(dropZeroWidth(`a${cp(c)}b`), `a${cp(c)}b`, hex(c));
});

test('encodeInvisible writes what the URL parser would', () => {
  for (const c of [0x20, ...SEPARATORS, ...ZERO_WIDTH, 0xd800, 0xdfff]) {
    const s = `?a=x${cp(c)}y${cp(c)}z`;
    assert.equal(encodeInvisible(s), new URL(`https://a.b/${s}`).search, hex(c));
  }
  assert.equal(encodeInvisible('?a=%20\\[x]'), '?a=%20\\[x]');
});

// ---- N8: the sources themselves ----

interface Finding {
  readonly line: number;
  readonly what: string;
}

// Written with the Unicode classes on purpose, apart from text.ts: nothing that is drawn as nothing or that sticks to its
// neighbour (combining marks, also inside a character class), and no unassigned or private code points.
const NOT_IN_SOURCE = /[\p{Cc}\p{Cf}\p{Cs}\p{Co}\p{Cn}\p{Zl}\p{Zp}\p{M}\p{Default_Ignorable_Code_Point}\u2800\ufffd]|(?! )\p{Zs}/u;

/**
 * Raw invisible characters anywhere, and raw non-ASCII characters outside comments and quoted strings: that is
 * where regular expressions are (and identifiers). A small scanner of states, not a parser of the language.
 */
function scanSource(text: string): Finding[] {
  const found: Finding[] = [];
  let line = 1;
  let state: 'code' | 'line' | 'block' | "'" | '"' | '`' = 'code';
  const chars = [...text];
  for (let i = 0; i < chars.length; i++) {
    const ch = chars[i] ?? '';
    const next = chars[i + 1] ?? '';
    if (ch === '\n') {
      line++;
      if (state === 'line') state = 'code';
      continue;
    }
    if (ch === '\r' && next === '\n') continue;
    if (NOT_IN_SOURCE.test(ch)) found.push({ line, what: `raw ${hex(ch.codePointAt(0) ?? 0)}` });
    else if (state === 'code' && ch > '~') found.push({ line, what: `raw ${ch} in code` });
    if (state === 'code') {
      if (ch === '/' && next === '/') state = 'line';
      else if (ch === '/' && next === '*') state = 'block';
      else if (ch === '/' && /[(=:,!&|?{};[\s]/.test(chars[i - 1] ?? ' ') && next !== ' ') {
        // A regular expression: everything in it counts as code, up to the closing slash outside a class.
        let inClass = false;
        for (i++; i < chars.length; i++) {
          const c = chars[i] ?? '';
          if (c === '\n') {
            i--;
            break;
          }
          if (c > '~' || NOT_IN_SOURCE.test(c)) found.push({ line, what: `raw ${hex(c.codePointAt(0) ?? 0)} in a regular expression` });
          if (c === '\\') i++;
          else if (c === '[') inClass = true;
          else if (c === ']') inClass = false;
          else if (c === '/' && !inClass) break;
        }
      } else if (ch === "'" || ch === '"' || ch === '`') state = ch;
    } else if (state === 'block') {
      if (ch === '*' && next === '/') {
        i++;
        state = 'code';
      }
    } else if (state !== 'line') {
      if (ch === '\\') i++;
      else if (ch === state) state = 'code';
    }
  }
  return found;
}

test('N8: the scanner finds raw characters in regular expressions, strings and comments', () => {
  const at = (s: string) => scanSource(s).map((f) => f.line);
  for (const c of [0xa0, 0x200b, 0x202e, 0x2028, 0x3000, 0xfeff, 0xad, 0x301, 0x2800, 0x00, 0xffff, 0xfe0f, 0xfffd]) {
    assert.deepEqual(at(`const a = 1;\nconst r = '${cp(c)}';\n`), [2], hex(c));
    assert.deepEqual(at(`// x${cp(c)}\n`), [1], hex(c));
    assert.deepEqual(at(`/* a\n ${cp(c)} */\n`), [2], hex(c));
    assert.deepEqual(at(`const r = /[${cp(c)}]/u;\n`), [1], hex(c));
  }
  // Visible letters: allowed in strings and comments, not in a regular expression.
  assert.deepEqual(at(`const s = '${cp(0x430)}'; // ${cp(0x430)}\n/* ${cp(0x430)} */ const t = \`${cp(0x430)}\`;`), []);
  for (const r of [`/[${cp(0x430)}]/`, `/a/.test(x) || /${cp(0x430)}/`, `/["'/]${cp(0x430)}/`, `f(/${cp(0x430)}/)`, `[/${cp(0x430)}/]`]) {
    assert.deepEqual(at(`const r = ${r};`), [1], r);
  }
  // A quote or a slash inside a regular expression does not hide what comes after it.
  assert.deepEqual(at(`const r = /'/;\nconst q = /${cp(0x430)}/;`), [2]);
  assert.deepEqual(at(`const r = /[/]{2}/;\nconst q = /${cp(0x430)}/;`), [2]);
  assert.deepEqual(at('const r = /[\\u0300-\\u036f]/g;\r\nconst s = "\\u200b";\r\n'), []);
});

test('N8: only \\u escapes in regular expressions, no raw invisible characters in the sources of this directory', () => {
  const dir = new URL('.', import.meta.url);
  const files = readdirSync(fileURLToPath(dir)).filter((f) => f.endsWith('.ts'));
  for (const must of ['credentials.ts', 'env-copy.ts', 'environment.ts', 'slug.ts', 'text.ts', 'urls.ts', 'urls.test.ts', 'text.test.ts']) {
    assert.ok(files.includes(must), must);
  }
  for (const f of files) {
    // Bytes, decoded strictly and with the BOM kept: a malformed sequence or a BOM is a finding too.
    const text = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(readFileSync(new URL(f, dir)));
    assert.deepEqual(scanSource(text), [], f);
  }
});

test('N11: no test of this directory asserts on the wall clock', () => {
  const dir = new URL('.', import.meta.url);
  const clocks = ['performance' + '.now', 'Date' + '.now', 'hr' + 'time', 'new ' + 'Date('];
  for (const f of readdirSync(fileURLToPath(dir)).filter((x) => x.endsWith('.ts'))) {
    const text = readFileSync(new URL(f, dir), 'utf8');
    for (const clock of clocks) assert.equal(text.includes(clock), false, `${f}: ${clock}`);
  }
});

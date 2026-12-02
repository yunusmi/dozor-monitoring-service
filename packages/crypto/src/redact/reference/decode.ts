// FROZEN copy of the redaction of 55a9d33, the oracle of differential.test.ts. Test support only: never imported by product code,
// never changed. A new version may only hide more than this one.
// Encoded text: the detectors also look at a decoded view, the ranges they find are mapped back to the original.
import { type Meter, type Span } from './scan.ts';

export interface View {
  readonly text: string;
  /** Position in the original text for every position of the view, the end included. */
  readonly starts: readonly number[];
}

const ENCODED = new RegExp(
  [
    '%[0-7][0-9A-Fa-f]',
    '\\\\u[0-9A-Fa-f]{4}',
    '\\\\x[0-7][0-9A-Fa-f]',
    '\\\\[nrt]',
    '&(?:quot|apos|amp|lt|gt|equals|colon|#[0-9]{1,5}|#x[0-9A-Fa-f]{1,4});',
    // Colours of a terminal, invisible characters, full-width forms.
    '\\u001b\\[[0-9;?]{0,16}[A-Za-z]',
    '[\\u200b-\\u200f\\u2060\\ufeff\\u00ad]',
    '[\\uff01-\\uff5e]',
  ].join('|'),
  'g',
);

const ENTITIES: ReadonlyMap<string, string> = new Map([
  ['quot', '"'],
  ['apos', "'"],
  ['amp', '&'],
  ['lt', '<'],
  ['gt', '>'],
  ['equals', '='],
  ['colon', ':'],
]);

const ESCAPES: ReadonlyMap<string, string> = new Map([
  ['\\n', '\n'],
  ['\\r', '\r'],
  ['\\t', '\t'],
]);

/** The single character of an encoded sequence, or an empty string for what is not visible. */
function decodeOne(sequence: string): string {
  const code = sequence.charCodeAt(0);
  if (code >= 0xff01 && code <= 0xff5e) return String.fromCharCode(code - 0xfee0);
  switch (sequence.charAt(0)) {
    case '%':
      return String.fromCharCode(Number.parseInt(sequence.slice(1), 16));
    case '\\':
      return ESCAPES.get(sequence) ?? String.fromCharCode(Number.parseInt(sequence.slice(2), 16));
    case '&': {
      const name = sequence.slice(1, -1);
      if (name.startsWith('#x')) return String.fromCharCode(Number.parseInt(name.slice(2), 16));
      if (name.startsWith('#')) return String.fromCharCode(Number.parseInt(name.slice(1), 10));
      return ENTITIES.get(name) ?? '';
    }
    default:
      return '';
  }
}

/** Null when nothing is encoded. `view` is the result of the previous level, for text that is encoded twice. */
export function decodeView(text: string, view: View | null, meter: Meter): View | null {
  const source = view?.text ?? text;
  meter.tick(source.length);
  let out = '';
  let position = 0;
  const starts: number[] = [];
  const origin = (index: number): number => view?.starts[index] ?? index;
  const copy = (until: number): void => {
    for (let i = position; i < until; i += 1) starts.push(origin(i));
    out += source.slice(position, until);
  };
  for (const match of source.matchAll(ENCODED)) {
    copy(match.index);
    const char = decodeOne(match[0]);
    if (char !== '') starts.push(origin(match.index));
    out += char;
    position = match.index + match[0].length;
  }
  if (position === 0) return null;
  copy(source.length);
  starts.push(text.length);
  return { text: out, starts };
}

export function toOriginal(view: View, span: Span): Span {
  return [view.starts[span[0]] ?? 0, view.starts[span[1]] ?? view.starts.at(-1) ?? 0];
}

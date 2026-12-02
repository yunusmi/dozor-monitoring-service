// Brackets of JSON, of util.inspect output and of PHP dumps, found in one pass: which object a position belongs to and where a
// structure ends. Strings are skipped; a string does not cross a line end (JSON and inspect never print a raw one), so a stray
// quote of prose cannot swallow the rest of the text.
import { type Meter } from './scan.ts';

export interface Structure {
  /** The position after the closing bracket of the structure opened at `start`; undefined without one. */
  end(start: number): number | undefined;
  /** The opening position of the innermost structure around `index`, -1 outside of all. */
  owner(index: number): number;
}

const OPENING = new Map([
  ['{', '}'],
  ['[', ']'],
]);

/** A single quote opens a string only where a value may start (`{ name: 'x' }`), not in `don't`. */
function opensSingleQuoted(text: string, quote: number): boolean {
  let i = quote - 1;
  while (i >= 0 && (text.charAt(i) === ' ' || text.charAt(i) === '\t' || text.charAt(i) === '\n' || text.charAt(i) === '\r')) i -= 1;
  return i < 0 || '{[,:(=>'.includes(text.charAt(i));
}

export function findStructure(text: string, meter: Meter): Structure {
  meter.tick(text.length * 2);
  const ends = new Map<number, number>();
  /** The owner of each position, as runs: from `start` on, until the next run, the owner is `owner`. */
  const runs: { start: number; owner: number }[] = [{ start: 0, owner: -1 }];
  const stack: number[] = [];
  const top = (): number => stack.at(-1) ?? -1;
  let quote = '';
  for (let i = 0; i < text.length; i += 1) {
    const char = text.charAt(i);
    if (quote !== '') {
      if (char === '\\') i += 1;
      else if (char === quote || char === '\n' || char === '\r') quote = '';
      continue;
    }
    if (char === '"' || ((char === "'" || char === '`') && opensSingleQuoted(text, i))) {
      quote = char;
      continue;
    }
    if (OPENING.has(char)) {
      stack.push(i);
      runs.push({ start: i + 1, owner: i });
      continue;
    }
    const open = top();
    if (open !== -1 && OPENING.get(text.charAt(open)) === char) {
      stack.pop();
      ends.set(open, i + 1);
      runs.push({ start: i + 1, owner: top() });
    }
  }
  return {
    end: (start) => ends.get(start),
    owner: (index) => {
      let low = 0;
      let high = runs.length - 1;
      while (low < high) {
        const middle = (low + high + 1) >> 1;
        if ((runs[middle]?.start ?? 0) <= index) low = middle;
        else high = middle - 1;
      }
      return runs[low]?.owner ?? -1;
    },
  };
}

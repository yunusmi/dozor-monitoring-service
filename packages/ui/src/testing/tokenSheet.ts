// Test support (not part of the kit): the custom properties that tokens.css defines for each theme, read from the file itself, so
// the contrast test checks what ships. tokens.browser.test.ts compares the result with what Chromium computes from the same file.
import { readFileSync } from 'node:fs';
import { join } from 'node:path';

export type TokenTable = Readonly<Record<string, string>>;

export interface TokenSheet {
  /** :root (the dark theme, the default). */
  dark: TokenTable;
  /** What <html data-theme="light"> sees: the light rule over :root. */
  light: TokenTable;
  /** Only what the light rule itself defines. */
  lightOwn: TokenTable;
}

const SELECTORS = { dark: ':root', light: ':root[data-theme="light"]' } as const;

/** The declarations of the one top-level rule with exactly this selector. Throws when it is missing or repeated. */
function block(css: string, selector: string): Record<string, string> {
  const text = css.replace(/\/\*[\s\S]*?\*\//g, '');
  const bodies: string[] = [];
  let i = 0;
  while (i < text.length) {
    const open = text.indexOf('{', i);
    if (open < 0) break;
    const close = text.indexOf('}', open);
    if (close < 0) throw new Error('unbalanced braces in tokens.css');
    if (text.slice(i, open).trim() === selector) bodies.push(text.slice(open + 1, close));
    i = close + 1;
  }
  if (bodies.length !== 1 || bodies[0] === undefined) throw new Error(`expected one ${selector} rule in tokens.css, found ${bodies.length}`);
  const out: Record<string, string> = {};
  for (const decl of bodies[0].split(';')) {
    if (decl.trim() === '') continue;
    const m = /^\s*(--[a-z0-9-]+)\s*:\s*([\s\S]+?)\s*$/.exec(decl);
    if (m?.[1] === undefined || m[2] === undefined) {
      if (/^\s*[a-z-]+\s*:/.test(decl)) continue; // a normal property (color-scheme)
      throw new Error(`unreadable declaration in ${selector}: ${JSON.stringify(decl.trim())}`);
    }
    if (m[1] in out) throw new Error(`${m[1]} is declared twice in ${selector}`);
    out[m[1]] = m[2].replace(/\s+/g, ' ');
  }
  return out;
}

/** A value that is exactly `var(--x)` takes the value of --x in the same theme (as the browser does); other values stay as written. */
function resolve(table: Record<string, string>): TokenTable {
  const out: Record<string, string> = {};
  const get = (name: string, depth: number): string => {
    const value = table[name];
    if (value === undefined) throw new Error(`unknown token ${name}`);
    const ref = /^var\((--[a-z0-9-]+)\)$/.exec(value);
    if (ref?.[1] === undefined) return value;
    if (depth > 10) throw new Error(`var() cycle at ${name}`);
    return get(ref[1], depth + 1);
  };
  for (const name of Object.keys(table)) out[name] = get(name, 0);
  return out;
}

export function parseTokenSheet(css: string): TokenSheet {
  const dark = block(css, SELECTORS.dark);
  const lightOwn = block(css, SELECTORS.light);
  const light = resolve({ ...dark, ...lightOwn });
  return { dark: resolve(dark), light, lightOwn: Object.fromEntries(Object.keys(lightOwn).map((n) => [n, light[n] ?? ''])) };
}

/** tokens.css of the package (tests run with the package as the working directory). */
export function readTokenSheet(): TokenSheet {
  return parseTokenSheet(readFileSync(join(process.cwd(), 'src', 'tokens', 'tokens.css'), 'utf8'));
}

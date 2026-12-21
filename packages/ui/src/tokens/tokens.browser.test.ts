// BROWSER TEST: needs the Chromium that Playwright installed (see the README of the package). Without it these tests are red, not skipped.
// The stylesheet is parsed by Chromium itself (computed custom properties), never by regular expressions: a regex "parser" read the
// broken file the same way the author did, while the browser dropped the whole :root rule.
import { readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { DARK, LIGHT } from '../testing/handoffTokens';
import { cleanupRun, runPage } from '../testing/chromium';
import { RETUNED } from '../testing/retunedTokens';
import { readTokenSheet } from '../testing/tokenSheet';

// a cold browser start on a loaded machine is slow; no assertion below is about speed
vi.setConfig({ testTimeout: 120_000, hookTimeout: 120_000 });

const KIT_EXTRA = ['--glow-problem', '--glow-dot', '--font-mono', '--color-accent-text'];
// what tokens.css says, as the contrast test reads it (testing/tokenSheet.ts); Chromium must compute the same
const sheet = readTokenSheet();
const retuned = (theme: 'dark' | 'light', name: string): boolean => RETUNED.some((r) => r.theme === theme && r.token === name);

/** Computed custom properties of <html> in both themes, read by Chromium after it parsed tokens.css and base.css. */
let dark: Record<string, string> = {};
let light: Record<string, string> = {};
let selectors: string[] = [];

function readTheme(theme: 'dark' | 'light', names: string[]): Record<string, string> {
  const result = runPage(`tokens-${theme}`, {
    theme,
    body: '<p>t</p>',
    script: `
      var names = ${JSON.stringify(names)};
      var cs = getComputedStyle(document.documentElement);
      var out = {};
      names.forEach(function (n) { out[n] = cs.getPropertyValue(n).trim(); });
      return out;`,
  });
  if (typeof result !== 'object' || result === null) throw new Error('no tokens');
  return Object.fromEntries(Object.entries(result).map(([k, v]) => [k, String(v)]));
}

beforeAll(() => {
  const names = [...new Set([...Object.keys(DARK), ...Object.keys(LIGHT), ...KIT_EXTRA, ...Object.keys(sheet.light)])];
  dark = readTheme('dark', names);
  light = readTheme('light', names);
  const probe = runPage('tokens-sheets', {
    body: '<p>t</p>',
    script: `
      var names = [];
      Array.prototype.forEach.call(document.styleSheets, function (s) {
        Array.prototype.forEach.call(s.cssRules, function (r) { if (r.selectorText) names.push(r.selectorText); });
      });
      return { names: names };`,
  });
  if (typeof probe === 'object' && probe !== null && 'names' in probe && Array.isArray(probe.names)) selectors = probe.names.map(String);
});

afterAll(() => { cleanupRun(); });

describe('tokens equal the handoff (or its listed retune, Q-45), as Chromium computes them', () => {
  it('the :root rule survives parsing (the comment must not end early)', () => {
    expect(selectors).toContain(':root');
    expect(selectors.some((n) => n.includes('data-theme'))).toBe(true);
    expect(dark['--color-bg']).toBe('#161826');
  });

  it('Chromium computes what the contrast test reads from the file', () => {
    for (const [name, value] of Object.entries(sheet.dark)) {
      if (!value.includes('var(')) expect(dark[name], `dark ${name}`).toBe(value);
    }
    for (const [name, value] of Object.entries(sheet.light)) {
      if (!value.includes('var(')) expect(light[name], `light ${name}`).toBe(value);
    }
  });

  it('dark theme (default): the handoff values, except the listed retunes', () => {
    for (const [name, value] of Object.entries(DARK)) if (!retuned('dark', name)) expect(dark[name], name).toBe(value);
  });

  it('light theme: the values of the light file, the rest inherited from dark', () => {
    for (const [name, value] of Object.entries(LIGHT)) if (!retuned('light', name)) expect(light[name], name).toBe(value);
    for (const name of Object.keys(DARK)) {
      if (!(name in LIGHT)) expect(light[name], `${name} falls through to dark`).toBe(dark[name]);
    }
  });

  it('the light ramps are the dark ramps read from the other end, where they are not retuned', () => {
    for (let i = 1; i <= 9; i += 1) {
      const name = `--color-accent-${(10 - i) * 100}`;
      if (!retuned('light', name) && !retuned('dark', `--color-accent-${i * 100}`)) expect(light[name], `accent-${i * 100}`).toBe(dark[`--color-accent-${i * 100}`]);
    }
    // neutral: light 300..900 = dark 800..200; light 100 and 200 are both #292b31 (the dark end) in the handoff
    for (let k = 3; k <= 9; k += 1) {
      const name = `--color-neutral-${k * 100}`;
      if (!retuned('light', name) && !retuned('dark', `--color-neutral-${(11 - k) * 100}`)) expect(light[name], `neutral-${k * 100}`).toBe(dark[`--color-neutral-${(11 - k) * 100}`]);
    }
    expect(light['--color-neutral-100']).toBe(light['--color-neutral-200']);
  });

  it('the kit tokens beyond the handoff exist', () => {
    expect(dark['--glow-problem']).toContain('24px');
    expect(dark['--glow-dot']).toBe('0 0 10px #9184d9'); // var() is resolved at computed-value time
    expect(dark['--font-mono']).toContain('monospace');
    // accent as text: a lighter accent in dark (AA on the button tints, T-376), accent-300 in light (AA 4.5:1, T-119)
    expect(dark['--color-accent-text']).toBe('#aba1e2');
    expect(light['--color-accent-text']).toBe(light['--color-accent-300']);
    expect(light['--color-accent-text']).toBe('#584e8d');
  });
});

describe('every stylesheet of the kit keeps all its rules in the browser', () => {
  const files = readdirSync(join(process.cwd(), 'src'), { recursive: true, encoding: 'utf8' }).filter((f) => f.endsWith('.css'));

  it('finds the stylesheets', () => {
    expect(files.length).toBeGreaterThan(25);
  });

  it('as many top-level rules as there are blocks in the text', () => {
    const sources = Object.fromEntries(files.map((f) => [f, readFileSync(join(process.cwd(), 'src', f), 'utf8')]));
    const result = runPage('sheet-rules', {
      body: '<p>t</p>',
      script: `
        var sources = ${JSON.stringify(sources)};
        var out = {};
        Object.keys(sources).forEach(function (f) {
          var sheet = new CSSStyleSheet();
          sheet.replaceSync(sources[f]);
          out[f] = sheet.cssRules.length;
        });
        return out;`,
    });
    // top-level blocks by brace depth, after removing comments the way the CSS tokenizer does
    const blocks = (text: string): number => {
      let depth = 0;
      let count = 0;
      for (const ch of text.replace(/\/\*[\s\S]*?\*\//g, '')) {
        if (ch === '{') {
          if (depth === 0) count += 1;
          depth += 1;
        } else if (ch === '}') depth -= 1;
      }
      return count;
    };
    const expected = Object.fromEntries(files.map((f) => [f, blocks(readFileSync(join(process.cwd(), 'src', f), 'utf8'))]));
    expect(result).toEqual(expected);
  });
});

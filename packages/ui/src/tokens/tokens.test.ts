// The stylesheet is parsed by Chromium itself (computed custom properties), never by regular expressions: a regex "parser" read the
// broken file the same way the author did, while the browser dropped the whole :root rule.
import { readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { beforeAll, describe, expect, it } from 'vitest';
import { blend, contrastRatio, parseHex, resolveColor, tokenRatio, type TokenPair } from '../contrast';
import { runPage } from '../testing/chromium';

// Copied by hand from the handoff: designs/_ds/nocturne-*/styles.css and designs/dozor-theme.css (README "Design tokens").
const DARK: Record<string, string> = {
  '--color-bg': '#161826',
  '--color-surface': '#232532',
  '--color-text': '#e9e9ed',
  '--color-accent': '#9184d9',
  '--color-accent-2': '#a7a1db',
  '--color-divider': 'color-mix(in srgb, #e9e9ed 16%, transparent)',
  '--color-neutral-100': '#f3f5fe', '--color-neutral-200': '#e4e7f5', '--color-neutral-300': '#cfd3e5',
  '--color-neutral-400': '#b2b6ca', '--color-neutral-500': '#9397ab', '--color-neutral-600': '#75798c',
  '--color-neutral-700': '#595d6c', '--color-neutral-800': '#3f424d', '--color-neutral-900': '#292b31',
  '--color-accent-100': '#f5f4ff', '--color-accent-200': '#e7e5fe', '--color-accent-300': '#d2cefd',
  '--color-accent-400': '#b5abfc', '--color-accent-500': '#968ae0', '--color-accent-600': '#796cbf',
  '--color-accent-700': '#5d5294', '--color-accent-800': '#423a6a', '--color-accent-900': '#2b2741',
  '--color-accent-2-100': '#f5f4ff', '--color-accent-2-200': '#e7e5fe', '--color-accent-2-300': '#d2cefd',
  '--color-accent-2-400': '#b5afe8', '--color-accent-2-500': '#9690c9', '--color-accent-2-600': '#7972a9',
  '--color-accent-2-700': '#5c5783', '--color-accent-2-800': '#423e5d', '--color-accent-2-900': '#2b293a',
  '--color-section': '#262a60', '--color-section-glow': '#353b80', '--color-section-ghost': '#4c5397',
  '--font-heading': '"Inter", system-ui, sans-serif',
  '--font-heading-weight': '500',
  '--font-body': '"Inter", system-ui, sans-serif',
  '--space-1': '2.8px', '--space-2': '5.6px', '--space-3': '8.4px', '--space-4': '11.2px', '--space-6': '16.8px', '--space-8': '22.4px',
  '--radius-sm': '4px', '--radius-md': '8px', '--radius-lg': '14px',
  '--shadow-sm': '0 0 0 1px #3f424d',
  '--shadow-md': '0 0 0 1px #595d6c, 0 6px 18px rgba(0,0,0,0.55)',
  '--shadow-lg': '0 0 0 1px #9397ab, 0 16px 40px rgba(0,0,0,0.65)',
};

const LIGHT: Record<string, string> = {
  '--color-bg': '#e4e7f5',
  '--color-surface': '#f3f5fe',
  '--color-text': '#292b31',
  '--color-accent': '#796cbf',
  '--color-divider': 'color-mix(in srgb, #292b31 14%, transparent)',
  '--color-neutral-100': '#292b31', '--color-neutral-200': '#292b31', '--color-neutral-300': '#3f424d',
  '--color-neutral-400': '#595d6c', '--color-neutral-500': '#75798c', '--color-neutral-600': '#9397ab',
  '--color-neutral-700': '#b2b6ca', '--color-neutral-800': '#cfd3e5', '--color-neutral-900': '#e4e7f5',
  '--color-accent-100': '#2b2741', '--color-accent-200': '#423a6a', '--color-accent-300': '#5d5294',
  '--color-accent-400': '#796cbf', '--color-accent-500': '#968ae0', '--color-accent-600': '#b5abfc',
  '--color-accent-700': '#d2cefd', '--color-accent-800': '#e7e5fe', '--color-accent-900': '#f5f4ff',
  '--color-section': '#e7e5fe', '--color-section-glow': '#d2cefd', '--color-section-ghost': '#b5abfc',
  '--shadow-sm': '0 0 0 1px #cfd3e5',
  '--shadow-md': '0 0 0 1px #cfd3e5, 0 6px 18px rgba(41, 43, 49, 0.12)',
  '--shadow-lg': '0 0 0 1px #b2b6ca, 0 16px 40px rgba(41, 43, 49, 0.18)',
};

const KIT_EXTRA = ['--glow-problem', '--glow-dot', '--font-mono'];

/** Computed custom properties of <html> in both themes, read by Chromium after it parsed tokens.css and base.css. */
let dark: Record<string, string> = {};
let light: Record<string, string> = {};
let sheets: { rules: number; names: string[] } = { rules: 0, names: [] };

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
  const names = [...new Set([...Object.keys(DARK), ...Object.keys(LIGHT), ...KIT_EXTRA])];
  dark = readTheme('dark', names);
  light = readTheme('light', names);
  const probe = runPage('tokens-sheets', {
    body: '<p>t</p>',
    script: `
      var names = [];
      var rules = 0;
      Array.prototype.forEach.call(document.styleSheets, function (s) {
        Array.prototype.forEach.call(s.cssRules, function (r) { rules += 1; if (r.selectorText) names.push(r.selectorText); });
      });
      return { rules: rules, names: names };`,
  });
  if (typeof probe === 'object' && probe !== null && 'rules' in probe && 'names' in probe && Array.isArray(probe.names)) {
    sheets = { rules: Number(probe.rules), names: probe.names.map(String) };
  }
}, 120_000);

describe('tokens equal the handoff, as Chromium computes them', () => {
  it('the :root rule survives parsing (the comment must not end early)', () => {
    expect(sheets.names).toContain(':root');
    expect(sheets.names.some((n) => n.includes('data-theme'))).toBe(true);
    expect(dark['--color-bg']).toBe('#161826');
  });

  it('dark theme (default)', () => {
    for (const [name, value] of Object.entries(DARK)) expect(dark[name], name).toBe(value);
  });

  it('light theme: the values of the light file, the rest inherited from dark', () => {
    for (const [name, value] of Object.entries(LIGHT)) expect(light[name], name).toBe(value);
    for (const [name, value] of Object.entries(DARK)) {
      if (!(name in LIGHT)) expect(light[name], `${name} falls through to dark`).toBe(value);
    }
  });

  it('the light ramps are the dark ramps read from the other end', () => {
    for (let i = 1; i <= 9; i += 1) {
      expect(light[`--color-accent-${(10 - i) * 100}`], `accent-${i * 100}`).toBe(dark[`--color-accent-${i * 100}`]);
    }
    // neutral: light 300..900 = dark 800..200; light 100 and 200 are both #292b31 (the dark end) in the handoff
    for (let k = 3; k <= 9; k += 1) {
      expect(light[`--color-neutral-${k * 100}`], `neutral-${k * 100}`).toBe(dark[`--color-neutral-${(11 - k) * 100}`]);
    }
    expect(light['--color-neutral-100']).toBe(light['--color-neutral-200']);
  });

  it('the kit tokens beyond the handoff exist', () => {
    expect(dark['--glow-problem']).toContain('24px');
    expect(dark['--glow-dot']).toBe('0 0 10px #9184d9'); // var() is resolved at computed-value time
    expect(dark['--font-mono']).toContain('monospace');
  });

  it('ships Inter from @fontsource, with no Google Fonts request in any stylesheet', () => {
    expect(readFileSync(join(process.cwd(), 'src/tokens/index.ts'), 'utf8')).toContain('@fontsource/inter/400.css');
    const all = readdirSync(join(process.cwd(), 'src'), { recursive: true, encoding: 'utf8' }).filter((f) => f.endsWith('.css') || f.endsWith('index.ts'));
    for (const f of all) expect(readFileSync(join(process.cwd(), 'src', f), 'utf8'), f).not.toMatch(/fonts\.googleapis|fonts\.gstatic/);
  });
});

describe('every stylesheet of the kit parses without a stray comment terminator', () => {
  const files = readdirSync(join(process.cwd(), 'src'), { recursive: true, encoding: 'utf8' }).filter((f) => f.endsWith('.css'));

  it('finds the stylesheets', () => {
    expect(files.length).toBeGreaterThan(25);
  });

  it.each(files)('%s: CSS comment syntax is /* ... */ and nothing of a comment is left over', (f) => {
    const text = readFileSync(join(process.cwd(), 'src', f), 'utf8');
    // the CSS tokenizer: a comment runs from "/*" to the FIRST "*/". Whatever is left after removing them is what the browser parses.
    const rest = text.replace(/\/\*[\s\S]*?\*\//g, '');
    expect(rest, 'text after a comment ended early').not.toContain('*/');
    expect(rest, 'unterminated comment').not.toContain('/*');
    expect((rest.match(/\{/g) ?? []).length).toBe((rest.match(/\}/g) ?? []).length);
  });

  it('the browser keeps every rule: as many top-level rules as there are blocks in the text', () => {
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

// ---------------------------------------------------------------------------------------------------------------------
// WCAG 2.x AA. Pairs are the text/background combinations the handoff prescribes ("Семантика шагов" + styles.css + the mockups).
// Tokens are NOT changed to pass: every failing pair is listed in KNOWN_FAILURES, reported to the owner and pinned here
// (the test fails if a listed pair starts to pass or a new one starts to fail, so the list cannot rot).
// ---------------------------------------------------------------------------------------------------------------------
const T = 4.5; // normal text
const UI = 3; // non-text: outlines, focus ring, dots, input borders

const PAIRS: TokenPair[] = [
  // text
  { name: 'text on bg', fg: '--color-text', bg: '--color-bg', min: T },
  { name: 'text on surface', fg: '--color-text', bg: '--color-surface', min: T },
  { name: 'text on neutral-800 (active menu item, toast, tooltip)', fg: '--color-text', bg: '--color-neutral-800', min: T },
  { name: 'accent text on bg (ghost/primary button, links)', fg: '--color-accent', bg: '--color-bg', min: T },
  { name: 'accent text on surface (card kicker, primary button on a card)', fg: '--color-accent', bg: '--color-surface', min: T },
  { name: 'accent-300 on bg (links)', fg: '--color-accent-300', bg: '--color-bg', min: T },
  { name: 'accent-200 on bg (text on a problem, open-incident KPI)', fg: '--color-accent-200', bg: '--color-bg', min: T },
  { name: 'accent-200 on surface (text on a problem)', fg: '--color-accent-200', bg: '--color-surface', min: T },
  { name: 'neutral-300 on bg (secondary text)', fg: '--color-neutral-300', bg: '--color-bg', min: T },
  { name: 'neutral-300 on surface (inactive menu item)', fg: '--color-neutral-300', bg: '--color-surface', min: T },
  { name: 'neutral-400 on bg (secondary text, timeline time)', fg: '--color-neutral-400', bg: '--color-bg', min: T },
  { name: 'neutral-400 on surface (captions, KPI label)', fg: '--color-neutral-400', bg: '--color-surface', min: T },
  { name: 'neutral-500 on bg (captions)', fg: '--color-neutral-500', bg: '--color-bg', min: T },
  { name: 'neutral-500 on surface (captions)', fg: '--color-neutral-500', bg: '--color-surface', min: T },
  { name: 'tag-accent: accent-100 on accent-800', fg: '--color-accent-100', bg: '--color-accent-800', min: T },
  { name: 'tag-accent-2: accent-2-100 on accent-2-800', fg: '--color-accent-2-100', bg: '--color-accent-2-800', min: T },
  { name: 'tag-neutral: neutral-100 on neutral-800', fg: '--color-neutral-100', bg: '--color-neutral-800', min: T },
  { name: 'avatar (neutral): neutral-100 on neutral-800', fg: '--color-neutral-100', bg: '--color-neutral-800', min: T },
  // text with opacity
  { name: 'field label (text 70%) on bg', fg: '--color-text', bg: '--color-bg', alpha: 0.7, min: T },
  { name: 'field label (text 70%) on surface', fg: '--color-text', bg: '--color-surface', alpha: 0.7, min: T },
  { name: 'muted text (text 55%) on bg', fg: '--color-text', bg: '--color-bg', alpha: 0.55, min: T },
  { name: 'muted text (text 55%) on surface', fg: '--color-text', bg: '--color-surface', alpha: 0.55, min: T },
  { name: 'placeholder (text 55%) on the input surface', fg: '--color-text', bg: '--color-surface', alpha: 0.55, min: T },
  { name: 'card meta, 11px (text 50%) on surface', fg: '--color-text', bg: '--color-surface', alpha: 0.5, min: T },
  { name: 'table header (text 60%) on bg', fg: '--color-text', bg: '--color-bg', alpha: 0.6, min: T },
  { name: 'card paragraph (opacity .8) on surface', fg: '--color-text', bg: '--color-surface', alpha: 0.8, min: T },
  { name: 'dialog paragraph (opacity .85) on surface', fg: '--color-text', bg: '--color-surface', alpha: 0.85, min: T },
  // non-text: outlines, borders, marks
  { name: 'accent outline/focus ring/dot on bg (non-text)', fg: '--color-accent', bg: '--color-bg', min: UI },
  { name: 'accent outline/focus ring on surface (non-text)', fg: '--color-accent', bg: '--color-surface', min: UI },
  { name: 'input border (divider) on the input surface (non-text)', fg: '--color-divider', bg: '--color-surface', min: UI },
  { name: 'segmented / secondary button border (divider) on bg (non-text)', fg: '--color-divider', bg: '--color-bg', min: UI },
  { name: 'healthy dot neutral-500 on bg (non-text)', fg: '--color-neutral-500', bg: '--color-bg', min: UI },
  { name: 'healthy bar neutral-600 on bg (non-text)', fg: '--color-neutral-600', bg: '--color-bg', min: UI },
  { name: 'degraded dot accent-600 on bg (non-text)', fg: '--color-accent-600', bg: '--color-bg', min: UI },
  { name: 'degraded bar accent-700 on bg (non-text)', fg: '--color-accent-700', bg: '--color-bg', min: UI },
  { name: 'toggle on: track accent-700 on bg (non-text)', fg: '--color-accent-700', bg: '--color-bg', min: UI },
  { name: 'toggle on: knob accent-100 on track accent-700 (non-text)', fg: '--color-accent-100', bg: '--color-accent-700', min: UI },
  { name: 'toggle off: track neutral-700 on bg (non-text)', fg: '--color-neutral-700', bg: '--color-bg', min: UI },
  { name: 'toggle off: knob neutral-400 on track neutral-700 (non-text)', fg: '--color-neutral-400', bg: '--color-neutral-700', min: UI },
  { name: 'timeline ring neutral-500 on bg (non-text)', fg: '--color-neutral-500', bg: '--color-bg', min: UI },
];

const KNOWN_FAILURES: Record<'dark' | 'light', string[]> = {
  dark: [
    'card meta, 11px (text 50%) on surface',
    'input border (divider) on the input surface (non-text)',
    'segmented / secondary button border (divider) on bg (non-text)',
    'degraded bar accent-700 on bg (non-text)',
    'toggle on: track accent-700 on bg (non-text)',
    'toggle off: track neutral-700 on bg (non-text)',
  ],
  light: [
    'accent text on bg (ghost/primary button, links)',
    'accent text on surface (card kicker, primary button on a card)',
    'neutral-500 on bg (captions)',
    'neutral-500 on surface (captions)',
    'muted text (text 55%) on bg',
    'muted text (text 55%) on surface',
    'placeholder (text 55%) on the input surface',
    'card meta, 11px (text 50%) on surface',
    'table header (text 60%) on bg',
    'input border (divider) on the input surface (non-text)',
    'segmented / secondary button border (divider) on bg (non-text)',
    'healthy bar neutral-600 on bg (non-text)',
    'degraded dot accent-600 on bg (non-text)',
    'degraded bar accent-700 on bg (non-text)',
    'toggle on: track accent-700 on bg (non-text)',
    'toggle off: track neutral-700 on bg (non-text)',
  ],
};

function failing(theme: Record<string, string>): string[] {
  return PAIRS.filter((p) => tokenRatio(theme, p) < p.min).map((p) => p.name);
}

describe('WCAG AA contrast of the handoff pairs', () => {
  it('the table is not empty and names are unique', () => {
    expect(new Set(PAIRS.map((p) => p.name)).size).toBe(PAIRS.length);
  });

  it('dark: failing pairs are exactly the reported ones', () => {
    expect(failing(dark).sort()).toEqual([...KNOWN_FAILURES.dark].sort());
  });

  it('light: failing pairs are exactly the reported ones', () => {
    expect(failing({ ...dark, ...light }).sort()).toEqual([...KNOWN_FAILURES.light].sort());
  });

  it('a misspelled token throws instead of being read as black', () => {
    const bad: TokenPair = { name: 'typo', fg: '--color-txet', bg: '--color-bg', min: 4.5 };
    expect(() => tokenRatio(dark, bad)).toThrow(/unknown token --color-txet/);
    expect(() => tokenRatio(dark, { ...bad, fg: '--color-text', bg: '--color-bgg' })).toThrow(/unknown token --color-bgg/);
  });

  it('a malformed colour or opacity throws', () => {
    expect(() => parseHex('red')).toThrow();
    expect(() => parseHex('#fff')).toThrow();
    expect(() => blend([0, 0, 0], [255, 255, 255], 1.5)).toThrow();
    expect(() => blend([0, 0, 0], [255, 255, 255], Number.NaN)).toThrow();
    expect(() => resolveColor('hsl(0 0% 0%)', [0, 0, 0])).toThrow();
  });

  it('the maths agree with known values: black on white is 21, a colour on itself is 1', () => {
    expect(contrastRatio([0, 0, 0], [255, 255, 255])).toBeCloseTo(21, 5);
    expect(contrastRatio([10, 20, 30], [10, 20, 30])).toBe(1);
    // the divider token is a 16% mix of the text colour over the backdrop, not an opaque colour
    expect(resolveColor(DARK['--color-divider'] ?? '', [22, 24, 38])).toEqual(blend(parseHex('#e9e9ed'), [22, 24, 38], 0.16));
  });

  it('prints the table (set DZ_CONTRAST_TABLE=1)', () => {
    const lines: string[] = [];
    for (const [name, theme] of [['dark', dark], ['light', { ...dark, ...light }]] as const) {
      for (const p of PAIRS) lines.push(`${name}\t${tokenRatio(theme, p).toFixed(2)}\t${p.min}\t${p.name}`);
    }
    if (process.env['DZ_CONTRAST_TABLE'] === '1') process.stdout.write(`${lines.join('\n')}\n`);
    expect(lines).toHaveLength(PAIRS.length * 2);
  });
});

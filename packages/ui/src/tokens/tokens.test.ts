// @vitest-environment node
// Reads the CSS files: in jsdom import.meta.url is not a file URL.
import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { blend, contrastRatio, parseHex, type Rgb } from './contrast';

const css = readFileSync(new URL('./tokens.css', import.meta.url), 'utf8');

function block(selector: string): Record<string, string> {
  const start = css.indexOf(`${selector} {`);
  if (start < 0) throw new Error(`no block ${selector}`);
  const end = css.indexOf('\n}', start);
  const vars: Record<string, string> = {};
  for (const m of css.slice(start, end).matchAll(/^\s*(--[\w-]+):\s*([^;]+);/gm)) {
    if (m[1] !== undefined && m[2] !== undefined) vars[m[1]] = m[2].trim();
  }
  return vars;
}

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

describe('tokens equal the handoff', () => {
  const dark = block(':root');
  const light = block(':root[data-theme="light"]');

  it('dark theme (default)', () => {
    for (const [name, value] of Object.entries(DARK)) expect(dark[name], name).toBe(value);
  });

  it('light theme', () => {
    for (const [name, value] of Object.entries(LIGHT)) expect(light[name], name).toBe(value);
  });

  it('light overrides nothing the handoff does not override', () => {
    expect(Object.keys(light).sort()).toEqual(Object.keys(LIGHT).sort());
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

  it('ships Inter from @fontsource, with no Google Fonts request', () => {
    expect(readFileSync(new URL('./index.ts', import.meta.url), 'utf8')).toContain('@fontsource/inter/400.css');
    for (const f of ['tokens.css', 'base.css', 'index.ts']) {
      expect(readFileSync(new URL(`./${f}`, import.meta.url), 'utf8')).not.toMatch(/fonts\.googleapis|fonts\.gstatic/);
    }
  });
});

// ---------------------------------------------------------------------------------------------------------------------
// WCAG 2.x AA. Pairs are the text/background combinations the handoff prescribes ("Семантика шагов" + styles.css).
// Tokens are NOT changed to pass: every failing pair is listed in KNOWN_FAILURES, reported to the owner and pinned here
// (the test fails if a listed pair starts to pass or a new one starts to fail, so the list cannot rot).
// ---------------------------------------------------------------------------------------------------------------------
interface Pair { name: string; fg: string; bg: string; alpha?: number; min: number }
const T = 4.5; // normal text
const UI = 3; // non-text: outlines, focus ring, dots

const PAIRS: Pair[] = [
  { name: 'text on bg', fg: '--color-text', bg: '--color-bg', min: T },
  { name: 'text on surface', fg: '--color-text', bg: '--color-surface', min: T },
  { name: 'text on neutral-800 (active menu item)', fg: '--color-text', bg: '--color-neutral-800', min: T },
  { name: 'accent text on bg (ghost/primary button, links)', fg: '--color-accent', bg: '--color-bg', min: T },
  { name: 'accent text on surface (card kicker, primary button on a card)', fg: '--color-accent', bg: '--color-surface', min: T },
  { name: 'accent-300 on bg (links)', fg: '--color-accent-300', bg: '--color-bg', min: T },
  { name: 'accent-200 on bg (text on a problem)', fg: '--color-accent-200', bg: '--color-bg', min: T },
  { name: 'accent-200 on surface (text on a problem)', fg: '--color-accent-200', bg: '--color-surface', min: T },
  { name: 'neutral-300 on bg (secondary text)', fg: '--color-neutral-300', bg: '--color-bg', min: T },
  { name: 'neutral-400 on bg (secondary text)', fg: '--color-neutral-400', bg: '--color-bg', min: T },
  { name: 'neutral-400 on surface (captions)', fg: '--color-neutral-400', bg: '--color-surface', min: T },
  { name: 'neutral-500 on bg (captions)', fg: '--color-neutral-500', bg: '--color-bg', min: T },
  { name: 'neutral-500 on surface (captions)', fg: '--color-neutral-500', bg: '--color-surface', min: T },
  { name: 'tag-accent: accent-100 on accent-800', fg: '--color-accent-100', bg: '--color-accent-800', min: T },
  { name: 'tag-accent-2: accent-2-100 on accent-2-800', fg: '--color-accent-2-100', bg: '--color-accent-2-800', min: T },
  { name: 'tag-neutral: neutral-100 on neutral-800', fg: '--color-neutral-100', bg: '--color-neutral-800', min: T },
  { name: 'field label (text 70%) on bg', fg: '--color-text', bg: '--color-bg', alpha: 0.7, min: T },
  { name: 'field label (text 70%) on surface', fg: '--color-text', bg: '--color-surface', alpha: 0.7, min: T },
  { name: 'muted text (text 55%) on bg', fg: '--color-text', bg: '--color-bg', alpha: 0.55, min: T },
  { name: 'muted text (text 55%) on surface', fg: '--color-text', bg: '--color-surface', alpha: 0.55, min: T },
  { name: 'card meta, 11px (text 50%) on surface', fg: '--color-text', bg: '--color-surface', alpha: 0.5, min: T },
  { name: 'table header (text 60%) on bg', fg: '--color-text', bg: '--color-bg', alpha: 0.6, min: T },
  { name: 'accent outline/focus ring/dot on bg (non-text)', fg: '--color-accent', bg: '--color-bg', min: UI },
  { name: 'accent outline/focus ring on surface (non-text)', fg: '--color-accent', bg: '--color-surface', min: UI },
  { name: 'healthy dot/bar neutral-600 on bg (non-text)', fg: '--color-neutral-600', bg: '--color-bg', min: UI },
  { name: 'healthy dot/bar neutral-500 on bg (non-text)', fg: '--color-neutral-500', bg: '--color-bg', min: UI },
];

function ratios(theme: Record<string, string>): Map<string, number> {
  const out = new Map<string, number>();
  for (const p of PAIRS) {
    const fg = parseHex(theme[p.fg] ?? '#000000');
    const bg = parseHex(theme[p.bg] ?? '#000000');
    const shown: Rgb = p.alpha === undefined ? fg : blend(fg, bg, p.alpha);
    out.set(p.name, contrastRatio(shown, bg));
  }
  return out;
}

const KNOWN_FAILURES: Record<'dark' | 'light', string[]> = {
  dark: ['card meta, 11px (text 50%) on surface'],
  light: [
    'accent text on bg (ghost/primary button, links)',
    'accent text on surface (card kicker, primary button on a card)',
    'neutral-500 on bg (captions)',
    'neutral-500 on surface (captions)',
    'muted text (text 55%) on bg',
    'muted text (text 55%) on surface',
    'card meta, 11px (text 50%) on surface',
    'table header (text 60%) on bg',
    'healthy dot/bar neutral-600 on bg (non-text)',
  ],
};

describe('WCAG AA contrast of the handoff pairs', () => {
  const dark = block(':root');
  const light = { ...dark, ...block(':root[data-theme="light"]') };
  for (const [theme, vars] of [['dark', dark], ['light', light]] as const) {
    it(`${theme}: failing pairs are exactly the reported ones`, () => {
      const r = ratios(vars);
      const failing = PAIRS.filter((p) => (r.get(p.name) ?? 0) < p.min).map((p) => p.name);
      expect(failing.sort()).toEqual([...KNOWN_FAILURES[theme]].sort());
    });
  }

  it('table (set DZ_CONTRAST_TABLE=1 to print it)', () => {
    const lines: string[] = [];
    for (const [theme, vars] of [['dark', dark], ['light', light]] as const) {
      const r = ratios(vars);
      for (const p of PAIRS) lines.push(`${theme}\t${(r.get(p.name) ?? 0).toFixed(2)}\t${p.min}\t${p.name}`);
    }
    if (process.env['DZ_CONTRAST_TABLE'] === '1') process.stdout.write(`${lines.join('\n')}\n`);
    expect(lines).toHaveLength(PAIRS.length * 2);
  });
});

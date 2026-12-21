// WCAG 2.x AA of every text/background (and mark/background) pair the kit and the panel paint, computed from tokens.css itself in
// both themes. No browser needed. Q-45 (owner, 2026-12-21): the tokens are retuned until every pair passes; this test fails as soon
// as one drops below AA (4.5:1 text, 3:1 large text and non-text). Print the table: DZ_CONTRAST_TABLE=1.
import { describe, expect, it } from 'vitest';
import { DARK, LIGHT } from '../testing/handoffTokens';
import { KIT_TOKENS, RETUNED } from '../testing/retunedTokens';
import { parseTokenSheet, readTokenSheet, type TokenTable } from '../testing/tokenSheet';
import { blend, contrastRatio, luminance, parseHex, resolveColor, tokenRatio, type Rgb, type TokenPair } from './index';

const T = 4.5; // normal text
const LARGE = 3; // text of 24px and more (18.66px bold)
const UI = 3; // non-text: outlines, focus ring, dots, bars, input borders, marks

const tint = (token: string, alpha: number): NonNullable<TokenPair['bgTint']> => ({ token, alpha });
const HOVER = tint('--color-text', 0.07); // side item, secondary button, segmented option, row hover in lists
const ROW = tint('--color-text', 0.04); // table row hover
const PRESSED = tint('--color-text', 0.14); // secondary button pressed

/** Texts that sit on the page, on cards and on hovered rows. */
function everywhere(fg: string, what: string, min = T): TokenPair[] {
  return [
    { name: `${what} on bg`, fg, bg: '--color-bg', min },
    { name: `${what} on surface`, fg, bg: '--color-surface', min },
    { name: `${what} on a hovered row of bg (text 7%)`, fg, bg: '--color-bg', bgTint: HOVER, min },
    { name: `${what} on a hovered row of surface (text 7%)`, fg, bg: '--color-surface', bgTint: HOVER, min },
    { name: `${what} on a hovered table row of surface (text 4%)`, fg, bg: '--color-surface', bgTint: ROW, min },
  ];
}

/** A mark on the page and on a card. */
function onGrounds(fg: string, what: string, min = UI): TokenPair[] {
  return [
    { name: `${what} on bg`, fg, bg: '--color-bg', min },
    { name: `${what} on surface`, fg, bg: '--color-surface', min },
  ];
}

const PAIRS: TokenPair[] = [
  // ---- text
  ...everywhere('--color-text', 'text'),
  { name: 'text on neutral-800 (active menu/side item, toast, tooltip, neutral tag)', fg: '--color-text', bg: '--color-neutral-800', min: T },
  { name: 'text on neutral-700 (on-call avatar initials)', fg: '--color-text', bg: '--color-neutral-700', min: T },
  { name: 'text on accent-800 (current on-call block)', fg: '--color-text', bg: '--color-accent-800', min: T },
  { name: 'text on a pressed secondary button (text 14%) on surface', fg: '--color-text', bg: '--color-surface', bgTint: PRESSED, min: T },
  ...everywhere('--color-neutral-200', 'neutral-200 (code, prose)'),
  ...everywhere('--color-neutral-300', 'neutral-300 (side items, secondary text)'),
  ...everywhere('--color-neutral-400', 'neutral-400 (captions, KPI label, timeline time)'),
  { name: 'neutral-400 on neutral-800 (environment line of the app switcher, D9)', fg: '--color-neutral-400', bg: '--color-neutral-800', min: T },
  { name: 'neutral-400 on the hovered app switcher (text 12% over neutral-800, app.css)', fg: '--color-neutral-400', bg: '--color-neutral-800', bgTint: tint('--color-text', 0.12), min: T },
  ...onGrounds('--color-neutral-500', 'neutral-500 captions (auth divider, incident note, search group; D9)', T),
  ...everywhere('--color-text-muted', 'muted text (hints, notes, onboarding counters, placeholders, card meta, table header; D9)'),
  { name: 'muted text on neutral-800 (selected palette item, hovered menu item, selected rows)', fg: '--color-text-muted', bg: '--color-neutral-800', min: T },
  ...onGrounds('--color-text-label', 'field label, tab, empty-state text (label colour)', T),
  { name: 'card paragraph (opacity .8) on surface', fg: '--color-text', bg: '--color-surface', alpha: 0.8, min: T },
  { name: 'dialog paragraph (opacity .85) on surface', fg: '--color-text', bg: '--color-surface', alpha: 0.85, min: T },
  // accent as text: buttons, links, outline tag, card kicker, checked segmented option
  ...onGrounds('--color-accent-text', 'accent text', T),
  { name: 'D12: primary button hover (accent 12%) on the dialog surface: accent text', fg: '--color-accent-text', bg: '--color-surface', bgTint: tint('--color-accent', 0.12), min: T },
  { name: 'primary button hover (accent 12%) on bg: accent text', fg: '--color-accent-text', bg: '--color-bg', bgTint: tint('--color-accent', 0.12), min: T },
  { name: 'primary button pressed (accent 22%, light 18%) on surface: accent text', fg: '--color-accent-text', bg: '--color-surface', bgTint: tint('--color-accent', 0.22), min: T },
  { name: 'primary button pressed (accent 22%, light 18%) on bg: accent text', fg: '--color-accent-text', bg: '--color-bg', bgTint: tint('--color-accent', 0.22), min: T },
  { name: 'ghost button hover (accent 10%) on surface: accent text', fg: '--color-accent-text', bg: '--color-surface', bgTint: tint('--color-accent', 0.1), min: T },
  { name: 'ghost button hover (accent 10%) on bg: accent text', fg: '--color-accent-text', bg: '--color-bg', bgTint: tint('--color-accent', 0.1), min: T },
  { name: 'ghost button pressed (accent 18%) on surface: accent text', fg: '--color-accent-text', bg: '--color-surface', bgTint: tint('--color-accent', 0.18), min: T },
  { name: 'ghost button pressed (accent 18%) on bg: accent text', fg: '--color-accent-text', bg: '--color-bg', bgTint: tint('--color-accent', 0.18), min: T },
  ...everywhere('--color-accent-300', 'accent-300 (links, problem text)'),
  ...everywhere('--color-accent-200', 'accent-200 (text on a problem, open-incident KPI, field error)'),
  { name: 'accent-200 on neutral-800 (danger menu item, hovered)', fg: '--color-accent-200', bg: '--color-neutral-800', min: T },
  { name: 'tag-accent / avatar: accent-100 on accent-800', fg: '--color-accent-100', bg: '--color-accent-800', min: T },
  { name: 'tag-accent-2: accent-2-100 on accent-2-800', fg: '--color-accent-2-100', bg: '--color-accent-2-800', min: T },
  { name: 'tag-neutral / avatar: neutral-100 on neutral-800', fg: '--color-neutral-100', bg: '--color-neutral-800', min: T },
  // ---- large text
  ...onGrounds('--color-neutral-600', 'the 48px 404 code (neutral-600, large text; D9)', LARGE),
  // ---- non-text
  ...onGrounds('--color-accent', 'accent outline / focus ring / problem dot / down bar (non-text)'),
  { name: 'progress fill accent on its track neutral-800 (non-text)', fg: '--color-accent', bg: '--color-neutral-800', min: UI },
  { name: 'toast icon accent on neutral-800 (non-text)', fg: '--color-accent', bg: '--color-neutral-800', min: UI },
  ...onGrounds('--color-border-control', 'input / checkbox / radio / code cell border (non-text)'),
  ...onGrounds('--color-border-control-hover', 'hovered input border (non-text)'),
  ...onGrounds('--color-neutral-500', 'healthy dot, timeline ring (non-text)'),
  ...onGrounds('--color-neutral-600', 'healthy bar, heat cell, unknown ring, sparkline bar, toggle-off ring (non-text)'),
  ...onGrounds('--color-accent-600', 'degraded dot (non-text)'),
  ...onGrounds('--color-accent-700', 'degraded bar and heat cell, toggle-on track (non-text)'),
  { name: 'toggle on: knob accent-100 on track accent-700 (non-text)', fg: '--color-accent-100', bg: '--color-accent-700', min: UI },
  { name: 'toggle off: knob neutral-400 on track neutral-700 (non-text)', fg: '--color-neutral-400', bg: '--color-neutral-700', min: UI },
];

/**
 * Pairs that are not held to 3:1, and why (WCAG 1.4.11 asks it of what is needed to identify a component or understand a graphic).
 * Kept here so a reviewer sees each exception; a name here must not also be in PAIRS.
 */
const NOT_REQUIRED: Record<string, string> = {
  'divider rules (--color-divider) on bg and surface': 'decorative separators between rows and sections',
  'secondary button and segmented group border (--color-divider)': 'the button text identifies the control; the checked option has an accent ring',
  'no-data stub of the uptime bars and the empty heat cell ring (neutral-800)': 'the absence of a mark; the 2px stub is a baseline, the days are in the label',
  'progress track (neutral-800) on bg': 'the fill against the track and the page carries the value',
  'toggle-off track fill (neutral-700) on bg': 'the neutral-600 ring draws the edge of the track at 3:1',
  'empty segments of the password meter (--color-divider)': 'the filled accent segments (3:1 and more) carry the strength; the rules list next to it says it in text',
  'card and row borders of the panel (neutral-700)': 'the content identifies the card; a selected or problem card uses accent or accent-600/700 borders',
};

/** The primary button pressed tint is 22% in dark and 18% in light (button.css). */
function forTheme(p: TokenPair, light: boolean): TokenPair {
  return light && p.bgTint !== undefined && p.name.startsWith('primary button pressed') ? { ...p, bgTint: { ...p.bgTint, alpha: 0.18 } } : p;
}

function failing(theme: TokenTable, light: boolean, pairs: readonly TokenPair[] = PAIRS): string[] {
  return pairs.map((p) => forTheme(p, light))
    .filter((p) => tokenRatio(theme, p) < p.min)
    .map((p) => `${p.name}: ${tokenRatio(theme, p).toFixed(2)} < ${p.min}`);
}

const sheet = readTokenSheet();
/** The handoff values, with the kit tokens set to what the components painted before T-376 (muted 55%, label 70%, divider borders). */
const before = (text: string, divider: string): Record<string, string> => ({
  '--color-text-muted': `color-mix(in srgb, ${text} 55%, transparent)`,
  '--color-text-label': `color-mix(in srgb, ${text} 70%, transparent)`,
  '--color-border-control': divider,
  '--color-border-control-hover': `color-mix(in srgb, ${text} 45%, transparent)`,
});
const HANDOFF_DARK: TokenTable = { ...DARK, ...before('#e9e9ed', DARK['--color-divider'] ?? ''), '--color-accent-text': DARK['--color-accent'] ?? '' };
const HANDOFF_LIGHT: TokenTable = { ...DARK, ...LIGHT, ...before('#292b31', LIGHT['--color-divider'] ?? ''), '--color-accent-text': LIGHT['--color-accent-300'] ?? '' };

function hue(hex: string): number {
  const [r8, g8, b8] = parseHex(hex);
  const [r, g, b] = [r8 / 255, g8 / 255, b8 / 255];
  const max = Math.max(r, g, b);
  const d = max - Math.min(r, g, b);
  if (d === 0) return 0;
  const h = max === r ? ((g - b) / d) % 6 : max === g ? (b - r) / d + 2 : (r - g) / d + 4;
  return (h * 60 + 360) % 360;
}

describe('WCAG AA of every pair, from tokens.css', () => {
  it('names are unique and the exceptions are not tested pairs', () => {
    expect(new Set(PAIRS.map((p) => p.name)).size).toBe(PAIRS.length);
    for (const name of Object.keys(NOT_REQUIRED)) expect(PAIRS.map((p) => p.name)).not.toContain(name);
  });

  it('dark: every pair meets AA', () => {
    expect(failing(sheet.dark, false)).toEqual([]);
  });

  it('light: every pair meets AA', () => {
    expect(failing(sheet.light, true)).toEqual([]);
  });

  it('the test bites: with the handoff values the reported pairs fail again (D9 light, D12 dark)', () => {
    const dark = failing(HANDOFF_DARK, false).join('\n');
    const light = failing(HANDOFF_LIGHT, true).join('\n');
    expect(dark).toContain('D12: primary button hover (accent 12%) on the dialog surface');
    expect(dark).toContain('degraded bar and heat cell, toggle-on track (non-text) on bg');
    expect(dark).toContain('neutral-400 on the hovered app switcher');
    expect(light).toContain('neutral-400 on the hovered app switcher');
    expect(light).toContain('neutral-400 on neutral-800 (environment line of the app switcher, D9)');
    expect(light).toContain('neutral-500 captions (auth divider, incident note, search group; D9) on bg');
    expect(light).toContain('the 48px 404 code (neutral-600, large text; D9) on bg');
    expect(light).toContain('degraded dot (non-text) on bg');
    // one token moved back is enough to turn the test red
    expect(failing({ ...sheet.light, '--color-neutral-500': LIGHT['--color-neutral-500'] ?? '' }, true).join('\n')).toContain('neutral-500 captions');
    expect(failing({ ...sheet.dark, '--color-text-muted': 'color-mix(in srgb, #e9e9ed 50%, transparent)' }, false).join('\n')).toContain('muted text');
  });

  it('a pair exactly at its minimum passes, a hair below fails', () => {
    const t: TokenTable = { '--a': '#767676', '--b': '#ffffff' };
    const ratio = tokenRatio(t, { name: 'x', fg: '--a', bg: '--b', min: 0 });
    expect(ratio).toBeCloseTo(4.54, 2); // the classic #767676 on white
    expect(failing(t, false, [{ name: 'at', fg: '--a', bg: '--b', min: ratio }])).toEqual([]);
    expect(failing(t, false, [{ name: 'above', fg: '--a', bg: '--b', min: ratio + 1e-9 }])).toHaveLength(1);
  });
});

describe('tokens.css against the handoff', () => {
  it('every departure from the handoff is listed in RETUNED, with its value (and nothing else departs)', () => {
    const departures = (own: TokenTable, handoff: TokenTable, theme: 'dark' | 'light'): string[] =>
      Object.keys(handoff).filter((n) => own[n] !== handoff[n]).map((n) => `${theme} ${n} ${handoff[n] ?? ''} -> ${own[n] ?? ''}`);
    const found = [...departures(sheet.dark, DARK, 'dark'), ...departures(sheet.lightOwn, LIGHT, 'light')].sort();
    expect(found).toEqual(RETUNED.map((r) => `${r.theme} ${r.token} ${r.handoff} -> ${r.kit}`).sort());
  });

  it('every handoff token is still defined in its theme', () => {
    for (const n of Object.keys(DARK)) expect(sheet.dark[n], n).toBeDefined();
    for (const n of Object.keys(LIGHT)) expect(sheet.lightOwn[n], n).toBeDefined();
  });

  it('the kit colour tokens beyond the handoff have the listed values', () => {
    for (const theme of ['dark', 'light'] as const) {
      for (const [n, v] of Object.entries(KIT_TOKENS[theme])) expect(sheet[theme][n], `${theme} ${n}`).toBe(v);
    }
  });

  it('a retuned token keeps its hue (within 3 degrees: 8-bit rounding of the greys) and gets darker or lighter only', () => {
    for (const r of RETUNED) {
      const d = Math.abs(hue(r.kit) - hue(r.handoff));
      expect(Math.min(d, 360 - d), `${r.theme} ${r.token}`).toBeLessThanOrEqual(3);
    }
  });

  it('the ramps stay in order: dark from light (100) to dark (900), light from dark (100) to light (900)', () => {
    for (const ramp of ['neutral', 'accent'] as const) {
      const lum = (t: TokenTable): number[] =>
        [1, 2, 3, 4, 5, 6, 7, 8, 9].map((i) => luminance(resolveColor(t[`--color-${ramp}-${i * 100}`] ?? '', [0, 0, 0])));
      const dark = lum(sheet.dark);
      const light = lum(sheet.light);
      for (let i = 1; i < 9; i += 1) {
        expect(dark[i], `dark ${ramp}-${(i + 1) * 100}`).toBeLessThanOrEqual(dark[i - 1] ?? 0);
        expect(light[i], `light ${ramp}-${(i + 1) * 100}`).toBeGreaterThanOrEqual(light[i - 1] ?? 1);
      }
    }
  });
});

describe('reading tokens.css', () => {
  it('resolves a var() reference in the theme that uses it', () => {
    const s = parseTokenSheet(':root { --a: #000000; --b: var(--a); }\n:root[data-theme="light"] { --a: #ffffff; color-scheme: light; }');
    expect(s.dark['--b']).toBe('#000000');
    expect(s.light['--b']).toBe('#ffffff');
    expect(s.lightOwn).toEqual({ '--a': '#ffffff' });
  });

  it('a missing or doubled rule, a doubled or unreadable declaration, an unknown reference or a cycle throws', () => {
    expect(() => parseTokenSheet(':root { --a: #000000; }')).toThrow(/one :root\[data-theme="light"\] rule/);
    expect(() => parseTokenSheet(':root { --a: #000000; } :root { --b: #000000; } :root[data-theme="light"] {}')).toThrow(/one :root rule/);
    expect(() => parseTokenSheet(':root { --a: #000000; --a: #111111; } :root[data-theme="light"] {}')).toThrow(/declared twice/);
    expect(() => parseTokenSheet(':root { --a #000000; } :root[data-theme="light"] {}')).toThrow(/unreadable declaration/);
    expect(() => parseTokenSheet(':root { --a: var(--nope); } :root[data-theme="light"] {}')).toThrow(/unknown token --nope/);
    expect(() => parseTokenSheet(':root { --a: var(--b); --b: var(--a); } :root[data-theme="light"] {}')).toThrow(/cycle/);
    expect(() => parseTokenSheet(':root { --a: #000000; :root[data-theme="light"] {}')).toThrow();
  });

  it('comments are not read as declarations', () => {
    const s = parseTokenSheet(':root { /* --x: #123456; */ --a: #000000; } :root[data-theme="light"] { --a: /* c */ #ffffff; }');
    expect(Object.keys(s.dark)).toEqual(['--a']);
    expect(s.light['--a']).toBe('#ffffff');
  });
});

describe('the contrast helpers', () => {
  it('a misspelled token throws instead of being read as black', () => {
    const bad: TokenPair = { name: 'typo', fg: '--color-txet', bg: '--color-bg', min: 4.5 };
    expect(() => tokenRatio(DARK, bad)).toThrow(/unknown token --color-txet/);
    expect(() => tokenRatio(DARK, { ...bad, fg: '--color-text', bg: '--color-bgg' })).toThrow(/unknown token --color-bgg/);
    expect(() => tokenRatio(DARK, { ...bad, fg: '--color-text', bgTint: { token: '--color-nope', alpha: 0.1 } })).toThrow(/unknown token --color-nope/);
  });

  it('a malformed colour or opacity throws', () => {
    expect(() => parseHex('red')).toThrow();
    expect(() => parseHex('#fff')).toThrow();
    expect(() => blend([0, 0, 0], [255, 255, 255], 1.5)).toThrow();
    expect(() => blend([0, 0, 0], [255, 255, 255], Number.NaN)).toThrow();
    expect(() => resolveColor('hsl(0 0% 0%)', [0, 0, 0])).toThrow();
    // a var() the sheet could not resolve is not a colour either
    expect(() => resolveColor('var(--color-accent)', [0, 0, 0])).toThrow();
  });

  it('the maths agree with known values', () => {
    expect(contrastRatio([0, 0, 0], [255, 255, 255])).toBeCloseTo(21, 5);
    expect(contrastRatio([10, 20, 30], [10, 20, 30])).toBe(1);
    // the divider token is a 16% mix of the text colour over the backdrop, not an opaque colour
    const ground: Rgb = [22, 24, 38];
    expect(resolveColor(DARK['--color-divider'] ?? '', ground)).toEqual(blend(parseHex('#e9e9ed'), ground, 0.16));
  });

  it('a tinted background is the tint mixed over the ground: hover (accent 12%) is closer to the accent than the plain ground', () => {
    const plain = tokenRatio(DARK, { name: 'p', fg: '--color-accent', bg: '--color-surface', min: 0 });
    const hover = tokenRatio(DARK, { name: 'h', fg: '--color-accent', bg: '--color-surface', bgTint: { token: '--color-accent', alpha: 0.12 }, min: 0 });
    expect(hover).toBeLessThan(plain);
  });

  it('prints the table (set DZ_CONTRAST_TABLE=1)', () => {
    const lines: string[] = [];
    for (const [name, now, before, light] of [
      ['dark', sheet.dark, HANDOFF_DARK, false],
      ['light', sheet.light, HANDOFF_LIGHT, true],
    ] as const) {
      for (const p of PAIRS) {
        const q = forTheme(p, light);
        lines.push(`${name}\t${tokenRatio(before, q).toFixed(2)}\t${tokenRatio(now, q).toFixed(2)}\t${p.min}\t${p.name}`);
      }
    }
    if (process.env['DZ_CONTRAST_TABLE'] === '1') process.stdout.write(`theme\thandoff\tkit\tmin\tpair\n${lines.join('\n')}\n`);
    expect(lines).toHaveLength(PAIRS.length * 2);
  });
});

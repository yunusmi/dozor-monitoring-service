// WCAG 2.x AA of the combinations the handoff prescribes, computed from the handoff token values (testing/handoffTokens.ts), which the
// browser test pins to what tokens.css really defines. No browser needed here.
// Tokens are NOT changed to pass: every failing pair is listed in KNOWN_FAILURES, reported to the owner and pinned (the test fails if a
// listed pair starts to pass or a new one starts to fail, so the list cannot rot). This is a REPORT, not a decision (Q-45).
import { describe, expect, it } from 'vitest';
import { DARK, LIGHT_EFFECTIVE } from '../testing/handoffTokens';
import { blend, contrastRatio, parseHex, resolveColor, tokenRatio, type TokenPair } from './index';

// Kit token beyond the handoff: accent as text colour. Dark = the accent itself; light = accent-300 (#5d5294) for AA (T-119).
const DARK_KIT: Readonly<Record<string, string>> = { ...DARK, '--color-accent-text': DARK['--color-accent'] ?? '' };
const LIGHT_KIT: Readonly<Record<string, string>> = { ...LIGHT_EFFECTIVE, '--color-accent-text': LIGHT_EFFECTIVE['--color-accent-300'] ?? '' };

const T = 4.5; // normal text
const UI = 3; // non-text: outlines, focus ring, dots, input borders, marks

const PAIRS: TokenPair[] = [
  // text
  { name: 'text on bg', fg: '--color-text', bg: '--color-bg', min: T },
  { name: 'text on surface', fg: '--color-text', bg: '--color-surface', min: T },
  { name: 'text on neutral-800 (active menu item, toast, tooltip)', fg: '--color-text', bg: '--color-neutral-800', min: T },
  { name: 'accent text on bg (ghost/primary button, links, outline tag)', fg: '--color-accent-text', bg: '--color-bg', min: T },
  { name: 'accent text on surface (card kicker, primary button on a card)', fg: '--color-accent-text', bg: '--color-surface', min: T },
  { name: 'accent-300 on bg (links)', fg: '--color-accent-300', bg: '--color-bg', min: T },
  { name: 'accent-200 on bg (text on a problem, open-incident KPI)', fg: '--color-accent-200', bg: '--color-bg', min: T },
  { name: 'accent-200 on surface (text on a problem)', fg: '--color-accent-200', bg: '--color-surface', min: T },
  { name: 'neutral-300 on bg (secondary text)', fg: '--color-neutral-300', bg: '--color-bg', min: T },
  { name: 'neutral-300 on surface (inactive menu item)', fg: '--color-neutral-300', bg: '--color-surface', min: T },
  { name: 'neutral-400 on bg (secondary text, timeline time)', fg: '--color-neutral-400', bg: '--color-bg', min: T },
  { name: 'neutral-400 on surface (captions, KPI label)', fg: '--color-neutral-400', bg: '--color-surface', min: T },
  { name: 'neutral-400 on neutral-800 (environment line of the switcher)', fg: '--color-neutral-400', bg: '--color-neutral-800', min: T },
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
  // text on hover and active backgrounds (the tint is mixed over the ground the button sits on)
  { name: 'primary button hover (accent 12%): accent text on surface', fg: '--color-accent-text', bg: '--color-surface', bgTint: { token: '--color-accent', alpha: 0.12 }, min: T },
  { name: 'primary button hover (accent 12%): accent text on bg', fg: '--color-accent-text', bg: '--color-bg', bgTint: { token: '--color-accent', alpha: 0.12 }, min: T },
  { name: 'primary button active (accent 22%, light 18%): accent text on surface', fg: '--color-accent-text', bg: '--color-surface', bgTint: { token: '--color-accent', alpha: 0.22 }, min: T },
  { name: 'primary button active (accent 22%, light 18%): accent text on bg', fg: '--color-accent-text', bg: '--color-bg', bgTint: { token: '--color-accent', alpha: 0.22 }, min: T },
  { name: 'ghost button hover (accent 10%): accent text on surface', fg: '--color-accent-text', bg: '--color-surface', bgTint: { token: '--color-accent', alpha: 0.1 }, min: T },
  { name: 'ghost button hover (accent 10%): accent text on bg', fg: '--color-accent-text', bg: '--color-bg', bgTint: { token: '--color-accent', alpha: 0.1 }, min: T },
  { name: 'ghost button active (accent 18%): accent text on surface', fg: '--color-accent-text', bg: '--color-surface', bgTint: { token: '--color-accent', alpha: 0.18 }, min: T },
  { name: 'ghost button active (accent 18%): accent text on bg', fg: '--color-accent-text', bg: '--color-bg', bgTint: { token: '--color-accent', alpha: 0.18 }, min: T },
  { name: 'secondary button active (text 14%): text on surface', fg: '--color-text', bg: '--color-surface', bgTint: { token: '--color-text', alpha: 0.14 }, min: T },
  // non-text: outlines, borders, marks
  { name: 'accent outline/focus ring/dot on bg (non-text)', fg: '--color-accent', bg: '--color-bg', min: UI },
  { name: 'accent outline/focus ring on surface (non-text)', fg: '--color-accent', bg: '--color-surface', min: UI },
  { name: 'input border (divider) on the input surface (non-text)', fg: '--color-divider', bg: '--color-surface', min: UI },
  { name: 'segmented / secondary button border (divider) on bg (non-text)', fg: '--color-divider', bg: '--color-bg', min: UI },
  { name: 'healthy dot neutral-500 on bg (non-text)', fg: '--color-neutral-500', bg: '--color-bg', min: UI },
  { name: 'healthy bar neutral-600 on bg (non-text)', fg: '--color-neutral-600', bg: '--color-bg', min: UI },
  { name: 'unknown dot ring neutral-600 on bg (non-text)', fg: '--color-neutral-600', bg: '--color-bg', min: UI },
  { name: 'no-data bar neutral-800 on bg (non-text)', fg: '--color-neutral-800', bg: '--color-bg', min: UI },
  { name: 'degraded dot accent-600 on bg (non-text)', fg: '--color-accent-600', bg: '--color-bg', min: UI },
  { name: 'degraded bar accent-700 on bg (non-text)', fg: '--color-accent-700', bg: '--color-bg', min: UI },
  { name: 'progress track neutral-800 on bg (non-text)', fg: '--color-neutral-800', bg: '--color-bg', min: UI },
  { name: 'progress fill accent on its track neutral-800 (non-text)', fg: '--color-accent', bg: '--color-neutral-800', min: UI },
  { name: 'toast icon accent on neutral-800 (non-text)', fg: '--color-accent', bg: '--color-neutral-800', min: UI },
  { name: 'toggle on: track accent-700 on bg (non-text)', fg: '--color-accent-700', bg: '--color-bg', min: UI },
  { name: 'toggle on: track accent-700 on surface, in a card (non-text)', fg: '--color-accent-700', bg: '--color-surface', min: UI },
  { name: 'toggle on: knob accent-100 on track accent-700 (non-text)', fg: '--color-accent-100', bg: '--color-accent-700', min: UI },
  { name: 'toggle off: track neutral-700 on bg (non-text)', fg: '--color-neutral-700', bg: '--color-bg', min: UI },
  { name: 'toggle off: track neutral-700 on surface, in a card (non-text)', fg: '--color-neutral-700', bg: '--color-surface', min: UI },
  { name: 'toggle off: knob neutral-400 on track neutral-700 (non-text)', fg: '--color-neutral-400', bg: '--color-neutral-700', min: UI },
  { name: 'timeline ring neutral-500 on bg (non-text)', fg: '--color-neutral-500', bg: '--color-bg', min: UI },
];

const KNOWN_FAILURES: Record<'dark' | 'light', string[]> = {
  dark: [
    'card meta, 11px (text 50%) on surface',
    'primary button hover (accent 12%): accent text on surface',
    'primary button active (accent 22%, light 18%): accent text on surface',
    'primary button active (accent 22%, light 18%): accent text on bg',
    'ghost button hover (accent 10%): accent text on surface',
    'ghost button active (accent 18%): accent text on surface',
    'ghost button active (accent 18%): accent text on bg',
    'input border (divider) on the input surface (non-text)',
    'segmented / secondary button border (divider) on bg (non-text)',
    'no-data bar neutral-800 on bg (non-text)',
    'degraded bar accent-700 on bg (non-text)',
    'progress track neutral-800 on bg (non-text)',
    'toggle on: track accent-700 on bg (non-text)',
    'toggle on: track accent-700 on surface, in a card (non-text)',
    'toggle off: track neutral-700 on bg (non-text)',
    'toggle off: track neutral-700 on surface, in a card (non-text)',
  ],
  light: [
    'neutral-400 on neutral-800 (environment line of the switcher)',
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
    'unknown dot ring neutral-600 on bg (non-text)',
    'no-data bar neutral-800 on bg (non-text)',
    'degraded dot accent-600 on bg (non-text)',
    'degraded bar accent-700 on bg (non-text)',
    'progress track neutral-800 on bg (non-text)',
    'progress fill accent on its track neutral-800 (non-text)',
    'toast icon accent on neutral-800 (non-text)',
    'toggle on: track accent-700 on bg (non-text)',
    'toggle on: track accent-700 on surface, in a card (non-text)',
    'toggle off: track neutral-700 on bg (non-text)',
    'toggle off: track neutral-700 on surface, in a card (non-text)',
  ],
};

/** The primary button pressed tint is 22% in dark and 18% in light (button.css): 22% over the light bg was 4.32:1, 18% reaches AA. */
function forTheme(p: TokenPair, light: boolean): TokenPair {
  return light && p.bgTint !== undefined && p.name.startsWith('primary button active') ? { ...p, bgTint: { ...p.bgTint, alpha: 0.18 } } : p;
}

function failing(theme: Readonly<Record<string, string>>, light = false): string[] {
  return PAIRS.filter((p) => tokenRatio(theme, forTheme(p, light)) < p.min).map((p) => p.name);
}

describe('WCAG AA contrast of the handoff pairs', () => {
  it('names are unique', () => {
    expect(new Set(PAIRS.map((p) => p.name)).size).toBe(PAIRS.length);
  });

  it('dark: failing pairs are exactly the reported ones', () => {
    expect(failing(DARK_KIT).sort()).toEqual([...KNOWN_FAILURES.dark].sort());
  });

  it('light: failing pairs are exactly the reported ones', () => {
    expect(failing(LIGHT_KIT, true).sort()).toEqual([...KNOWN_FAILURES.light].sort());
  });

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
  });

  it('the maths agree with known values', () => {
    expect(contrastRatio([0, 0, 0], [255, 255, 255])).toBeCloseTo(21, 5);
    expect(contrastRatio([10, 20, 30], [10, 20, 30])).toBe(1);
    // the divider token is a 16% mix of the text colour over the backdrop, not an opaque colour
    expect(resolveColor(DARK['--color-divider'] ?? '', [22, 24, 38])).toEqual(blend(parseHex('#e9e9ed'), [22, 24, 38], 0.16));
  });

  it('a tinted background is the tint mixed over the ground: hover (accent 12%) is closer to the accent than the plain ground', () => {
    const plain = tokenRatio(DARK, { name: 'p', fg: '--color-accent', bg: '--color-surface', min: 0 });
    const hover = tokenRatio(DARK, { name: 'h', fg: '--color-accent', bg: '--color-surface', bgTint: { token: '--color-accent', alpha: 0.12 }, min: 0 });
    expect(hover).toBeLessThan(plain);
  });

  it('prints the table (set DZ_CONTRAST_TABLE=1)', () => {
    const lines: string[] = [];
    for (const [name, theme] of [['dark', DARK_KIT], ['light', LIGHT_KIT]] as const) {
      for (const p of PAIRS) lines.push(`${name}\t${tokenRatio(theme, forTheme(p, theme === LIGHT_KIT)).toFixed(2)}\t${p.min}\t${p.name}`);
    }
    if (process.env['DZ_CONTRAST_TABLE'] === '1') process.stdout.write(`${lines.join('\n')}\n`);
    expect(lines).toHaveLength(PAIRS.length * 2);
  });
});

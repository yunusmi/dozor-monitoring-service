// Test support (not part of the kit): every place where tokens.css departs from the handoff values (testing/handoffTokens.ts).
// Q-45 (owner, 2026-12-21): the theme tokens are retuned so every text/background pair meets WCAG AA; lightness changes, hue stays.
// contrast.test.ts fails when tokens.css differs from the handoff anywhere this list does not name, so the list cannot rot.

export interface Retuned {
  theme: 'dark' | 'light';
  token: string;
  handoff: string;
  kit: string;
  /** What needed it (the pair names of contrast.test.ts). */
  why: string;
}

export const RETUNED: readonly Retuned[] = [
  { theme: 'dark', token: '--color-neutral-400', handoff: '#b2b6ca', kit: '#c3c6d5', why: 'environment line of the app switcher on its hover ground (text 12% over neutral-800): 3.64 -> 4.59:1' },
  { theme: 'dark', token: '--color-neutral-800', handoff: '#3f424d', kit: '#3a3d47', why: 'with neutral-400: the hovered switcher; muted text (62%) on a selected or hovered row: 4.13 (60%) -> 4.57:1' },
  { theme: 'dark', token: '--color-accent-700', handoff: '#5d5294', kit: '#7267ab', why: 'degraded bar and heat cell, toggle-on track: 2.6/2.2:1 -> 3.6/3.1:1 on bg/surface' },
  { theme: 'light', token: '--color-accent', handoff: '#796cbf', kit: '#6354b5', why: 'progress fill and toast icon on neutral-800: 2.99 -> 4.07:1; room for the 600/700 steps above it' },
  { theme: 'light', token: '--color-accent-300', handoff: '#5d5294', kit: '#584e8d', why: 'accent text (light --color-accent-text) on the pressed tint of the darker accent: 4.36 (handoff accent-300) -> 4.67:1' },
  { theme: 'light', token: '--color-accent-400', handoff: '#796cbf', kit: '#6354b5', why: 'stays equal to the light accent' },
  { theme: 'light', token: '--color-accent-500', handoff: '#968ae0', kit: '#695db9', why: 'keeps the light ramp in order between 400 and 600' },
  { theme: 'light', token: '--color-accent-600', handoff: '#b5abfc', kit: '#7268be', why: 'degraded dot: 1.67 -> 3.84:1 on bg' },
  { theme: 'light', token: '--color-accent-700', handoff: '#d2cefd', kit: '#7e78c4', why: 'degraded bar and heat cell, toggle-on track: 1.22 -> 3.17:1 on bg' },
  { theme: 'light', token: '--color-neutral-400', handoff: '#595d6c', kit: '#4a4d59', why: 'environment line of the app switcher on neutral-800 4.40 -> 5.65:1, on its hover ground (text 12%) 3.58 -> 4.59:1' },
  { theme: 'light', token: '--color-neutral-500', handoff: '#75798c', kit: '#5a5d6c', why: 'captions (auth divider, incident note): 3.50 -> 5.30:1 on bg' },
  { theme: 'light', token: '--color-neutral-600', handoff: '#9397ab', kit: '#7d829a', why: 'healthy bar, unknown ring, toggle ring, 404 code: 2.35 -> 3.08:1 on bg' },
];

/** Kit tokens beyond the handoff, per theme, with the value tokens.css gives them (a var() reference resolved). */
export const KIT_TOKENS: Readonly<Record<'dark' | 'light', Readonly<Record<string, string>>>> = {
  dark: {
    // accent as text, made lighter than the accent (same hue) for the hover and pressed tints; was var(--color-accent) (T-119)
    '--color-accent-text': '#aba1e2',
    '--color-text-muted': 'color-mix(in srgb, #e9e9ed 62%, transparent)',
    '--color-text-label': 'color-mix(in srgb, #e9e9ed 70%, transparent)',
    '--color-border-control': 'color-mix(in srgb, #e9e9ed 40%, transparent)',
    '--color-border-control-hover': 'color-mix(in srgb, #e9e9ed 60%, transparent)',
  },
  light: {
    '--color-accent-text': '#584e8d', // var(--color-accent-300)
    '--color-text-muted': 'color-mix(in srgb, #292b31 74%, transparent)',
    '--color-text-label': 'color-mix(in srgb, #292b31 80%, transparent)',
    '--color-border-control': 'color-mix(in srgb, #292b31 55%, transparent)',
    '--color-border-control-hover': 'color-mix(in srgb, #292b31 74%, transparent)',
  },
};

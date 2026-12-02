// Test support (not part of the kit): the token values of the handoff, copied by hand from designs/_ds/nocturne-*/styles.css and
// designs/dozor-theme.css (README "Design tokens"). The browser test compares them with what Chromium computes from tokens.css;
// the contrast test uses them directly, so it needs no browser.
export const DARK: Readonly<Record<string, string>> = {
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

export const LIGHT: Readonly<Record<string, string>> = {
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

/** What the light theme sees: its own values over the dark ones (the light file overrides only part of the tokens). */
export const LIGHT_EFFECTIVE: Readonly<Record<string, string>> = { ...DARK, ...LIGHT };

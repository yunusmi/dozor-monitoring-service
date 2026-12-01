# @dozor/ui - Nocturne kit

React components and CSS tokens of the Dozor design system (handoff: README "Визуальная система", `designs/_ds/*/styles.css`,
`designs/dozor-theme.css`). Plain CSS next to each component, no CSS-in-JS, no text inside components (all strings are props:
i18n lives in the apps), Phosphor icons by deep import (`@phosphor-icons/react/dist/ssr/<Icon>`).

## Use

```ts
import '@dozor/ui/tokens';                        // once per app: Inter (@fontsource), tokens (dark + light), base
import { Button } from '@dozor/ui/button';         // one entry per component; it imports its own .css
import { applyTheme, themeAttributes } from '@dozor/ui/tokens';
import { tokenRatio, contrastRatio } from '@dozor/ui/contrast';   // WCAG helpers for the apps' own pairs
```

`applyTheme('light')` sets `<html data-theme="light">` in the browser and does nothing on the server; `themeAttributes('light')` is
the pure version for rendering `<html>` yourself.

The `exports` map of the package is `./*` -> `./src/*/index.ts`, so the entry is the directory name. A bundler that handles CSS
side-effect imports (Vite, Astro) is required. Dialog, Drawer and the toast region are portals: they render nothing on the server and
mount after hydration (the server HTML never contains them, so hydration has nothing to mismatch).

## Components

button (Button, ButtonLink, IconButton), tag, card (Card, CardText), input, textarea, select, field, segmented, checkbox, radio (Radio,
RadioGroup), toggle, dialog (Dialog, DialogText), drawer, tabs, table (Table, Th, Td), toast (ToastProvider, useToast), tooltip, menu,
avatar, status-dot, uptime-bars, sparkline, progress, code-block, empty-state, banner, kpi-card, timeline-row, code-input,
password-meter, shell (Sidebar, SidebarItem, IconRail, IconRailItem, TopBar, BottomActions). `internal/` and `testing/` are not public.

Group controls (Segmented, RadioGroup, CodeInput, Toggle) take the props that `Field` hands to its child (`id`, `aria-describedby`,
`aria-invalid`, `aria-required`, `aria-labelledby`), so hint and error are read everywhere.

## Rules the kit keeps

- Healthy is neutral and quiet; a problem uses the accent as a line, a dot, an outline or a glow, never a large fill.
- Focus ring: 2px accent, offset 2px (`tokens/base.css`). Disabled: opacity .45. Content is never dimmed with `opacity` on a container
  (Card and Dialog bodies are plain; use `CardText` / `DialogText` for the softened paragraph).
- State is not colour alone for the main pairs: a problem status dot has a ring and a down uptime bar is 3px taller (`cue="shape"`,
  the default; `cue="none"` is exactly the mockup, open question Q-45 for the owner). Degraded is as in the mockups (accent-600 dot,
  accent-700 bar). Errors carry an icon, toggles a knob position, the password meter and the dot carry a text value.
- Forced colours (Windows high contrast): dots, bars, toggles, segmented, checkbox/radio, progress, meter and the focus ring have
  `@media (forced-colors: active)` rules.
- Motion (pulse, toast, progress, spinner) stops under `prefers-reduced-motion` (global rule in `tokens/base.css` plus local ones).
- Touch targets: `size="touch"` is 44px, `size="lg"` is 48px (sticky mobile actions), `touch` on checkbox, radio, toggle, menu, tabs,
  segmented and sidebar items; the icon rail item is 44x44.
- Modals (Dialog, Drawer): the rest of the page is `inert`, Tab is trapped and focus is pulled back if it ever lands outside, Escape
  closes from anywhere (a menu or a tooltip that consumes Escape first keeps it), a drag from the panel to the backdrop does not
  close, one shared scroll-lock counter, React events do not bubble out of the portal. The toast region stays active.
- A `Banner` is not announced by default (`announce="polite" | "assertive"` opts in).
- `Button loading` stays focusable (`aria-disabled`, not `disabled`) so focus is not thrown to `<body>`.
- Extra tokens not in the handoff: `--glow-problem` and `--glow-dot` (README "Тени"), `--font-mono`.

## Tests

Vitest + Testing Library + jsdom for semantics, keyboard, ARIA and state logic; `ssr.test.ts` runs in the node environment (no DOM) and
`hydrate.test.tsx` hydrates the server HTML. `tokens/tokens.test.ts` and `kit.browser.test.tsx` load the real stylesheets in the
Chromium that Playwright installed (the browser binary is started directly, headless; `testing/chromium.ts`): they compare the
computed custom properties and the computed styles of the components with the handoff in both themes, check the WCAG AA contrast of
the prescribed pairs (the pairs that fail in the handoff are listed as `KNOWN_FAILURES`, not "fixed") and write gallery screenshots
to `<os temp>/dozor-ui-t026/shots`. They do not replace a look at the screenshots next to the mockups, and no test covers hover,
touch, the browser's own form controls or other browsers.

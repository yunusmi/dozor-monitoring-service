# @dozor/ui - Nocturne kit

React components and CSS tokens of the Dozor design system (handoff: README "Визуальная система", `designs/_ds/*/styles.css`,
`designs/dozor-theme.css`). Plain CSS next to each component, no CSS-in-JS, no text inside components (all strings are props:
i18n lives in the apps), Phosphor icons by deep import (`@phosphor-icons/react/dist/ssr/<Icon>`).

## Use

```ts
import '@dozor/ui/tokens';                        // once per app: Inter (@fontsource), tokens (dark + light), base
import { Button } from '@dozor/ui/button';         // one entry per component; it imports its own .css
import { applyTheme, themeAttributes } from '@dozor/ui/theme';    // theme helpers, no CSS injected (tokens re-exports them)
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
avatar, status-dot, uptime-bars, brand (DozorMark: the mark 'Signal D' in a size and an ok/incident/offline state; DozorLogo: mark and word), sparkline, progress, code-block, empty-state, banner, kpi-card, timeline-row, code-input,
password-meter, qr-code (QrCode: draws the `modules` of an encoder such as `qrcode`, black on white with a quiet zone in every
theme; the kit encodes nothing), shell (Sidebar, SidebarItem, IconRail, IconRailItem, TopBar, BottomActions). `internal/` and `testing/` are not public.

Group controls (Segmented, RadioGroup, CodeInput, Toggle) take the props that `Field` hands to its child (`id`, `aria-describedby`,
`aria-invalid`, `aria-required`, `aria-labelledby`), so hint and error are read everywhere.

## Rules the kit keeps

- Healthy is neutral and quiet; a problem uses the accent as a line, a dot, an outline or a glow, never a large fill.
- Focus ring: 2px accent, offset 2px (`tokens/base.css`). Disabled: opacity .45. Content is never dimmed with `opacity` on a container
  (Card and Dialog bodies are plain; use `CardText` / `DialogText` for the softened paragraph). The children of a Card are items of
  the card itself (gap 5.6px as in the mockups); the parts of a Dialog body are 14px apart. There is no dialog entrance animation
  (the mockup's 0.2s fade would make a stacking context while it runs).
- State is not colour alone for the main pairs: a problem status dot has a ring, a down uptime bar is 3px taller and a degraded bar
  is 60% high (`cue="shape"`, the default; `cue="none"` is exactly the mockup). Degraded colours: accent-600 dot, accent-700 bar.
- Forced colours (Windows high contrast): dots, bars, toggles, segmented, checkbox/radio, progress, meter and the focus ring have
  `@media (forced-colors: active)` rules (they are checked as rules in the parsed stylesheet, not rendered in a forced-colours view).
- Motion (pulse, toast, progress, spinner) stops under `prefers-reduced-motion` (global rule in `tokens/base.css` plus local ones).
- Touch targets: `size="touch"` is 44px, `size="lg"` is 48px (sticky mobile actions), `touch` on checkbox, radio, toggle, menu, tabs,
  segmented and sidebar items; the icon rail item is 44x44; a toggle row is at least 24px.
- Modals (Dialog, Drawer): the rest of the page is `inert` (also what is added to `<body>` later), the modal opened last is the active
  one (also across React roots) and paints last, Tab is trapped and focus is pulled back to the last focused field if it ever lands
  outside, Escape closes from anywhere (a menu or a tooltip that consumes it with `preventDefault` first keeps it), a drag from the
  panel to the backdrop does not close, one shared scroll-lock counter, focus returns to the opener. The events of the dialog do not
  reach the React components that render it, but they DO reach `document` listeners (only React's own propagation is stopped), so a
  page shortcut such as Ctrl+K keeps working. The toast region stays active.
- A `Banner` is not announced by default (`announce="polite" | "assertive"` opts in).
- `Button loading` stays focusable (`aria-disabled`, not `disabled`) so focus is not thrown to `<body>`.
- `CodeInput`: `onComplete` fires when the code BECOMES complete or a whole code is put in at once, never per keystroke over a
  complete code; a pasted message yields a code only when it holds exactly one separate run of the right length; `getValueLabel`
  announces the whole value.
- Extra tokens not in the handoff: `--glow-problem` and `--glow-dot` (README "Тени"), `--font-mono`, `--color-accent-text` (accent as
  text), and for AA (T-376) `--color-text-muted` (hints, notes, placeholders, card meta, table header, `.dz-text-muted`),
  `--color-text-label` (field labels, tabs, empty-state text), `--color-border-control` and `--color-border-control-hover` (input,
  checkbox, radio and code cell borders). Use them instead of `color-mix(... var(--color-text) N% ...)`: the light theme needs
  other strengths than the dark one.

## Open product points (Q-45, for the owner; the kit has NOT silently decided them)

The defaults below are what the code does today; each is a prop or a one-line change.

- `cue="shape"` is the default of StatusDot and UptimeBars (a ring on a problem dot, a 3px taller down bar, a 60% high degraded bar). `cue="none"` is the mockup.
- Toasts stack (up to 3, each for 2.4 s); the prototype replaces the current toast.
- The last timeline row has no connecting line; in the A2 mockup every row has one.
- Small differences from the mockups: Banner gap 16.8px (mockup 16), Banner dot 8px (mockup 10), Sidebar gap 5.6px (mockup 4 and 2).
- In the light theme the handoff's accent-800 (tag and avatar ground) is almost the page ground; accent tags and avatars nearly
  disappear (the tag text itself keeps 11.6:1). Not changed by T-376.
- Contrast (answered 2026-12-21: retune): `contrast/contrast.test.ts` reads `tokens/tokens.css` and fails when any text/background
  pair of the kit or the panel drops below WCAG AA in either theme (4.5:1 text, 3:1 large text and marks). Every token that differs
  from the handoff is listed with its handoff value in `testing/retunedTokens.ts` (hue kept, lightness changed); the pairs not held
  to 3:1 (decorative rules, the no-data stub, the progress track) are listed in the test with the reason.

## Tests

Vitest + Testing Library + jsdom for semantics, keyboard, ARIA and state logic; `ssr.test.ts` runs in the node environment (no DOM)
and `hydrate.test.tsx` hydrates the server HTML. The contrast test needs no browser.

**Browser tests (`*.browser.test.*`: `kit.browser.test.tsx`, `tokens/tokens.browser.test.ts`) need the Chromium that Playwright
installed** (for example `playwright install chromium`, or an existing `ms-playwright` folder). Without it they are RED, not skipped
(skipped tests are red in this repository): a machine or a CI job without the browser fails them. They start the browser binary
directly, headless, and compare the computed custom properties and computed styles of the components with the handoff in both
themes. How the harness (`testing/chromium.ts`) treats the machine: a folder of its own per run from `mkdtemp`, removed afterwards; a
profile folder per launch, removed; the binary only from an absolute, validated path (`PLAYWRIGHT_BROWSERS_PATH` must be absolute and
not `0`; builds are compared as numbers); no network (background networking and component updates off, every host name unresolvable);
the sandbox stays on and is switched off only where it cannot start (root on Linux, or the browser says it has no usable sandbox, or
`DZ_CHROMIUM_NO_SANDBOX=1`). Set `DZ_SHOTS_DIR` to an absolute folder to keep the gallery screenshots; otherwise they go with the run.

No test covers hover, touch, the browser's own form controls, a forced-colours view, a screen reader, or any browser but Chromium; the
modal behaviour (inert, focus, Escape) is exercised in jsdom, not in a browser. The screenshots still need a person next to the mockups.

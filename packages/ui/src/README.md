# @dozor/ui - Nocturne kit

React components and CSS tokens of the Dozor design system (handoff: README "Визуальная система", `designs/_ds/*/styles.css`,
`designs/dozor-theme.css`). Plain CSS next to each component, no CSS-in-JS, no text inside components (all strings are props:
i18n lives in the apps), Phosphor icons by deep import (`@phosphor-icons/react/dist/ssr/<Icon>`).

## Use

```ts
import '@dozor/ui/tokens';                       // once per app: Inter (@fontsource), tokens (dark + light), base
import { Button } from '@dozor/ui/button';        // one entry per component; it imports its own .css
import { applyTheme } from '@dozor/ui/tokens';    // applyTheme('light') sets <html data-theme="light">
```

The `exports` map of the package is `./*` -> `./src/*/index.ts`, so the entry is the directory name. A bundler that handles CSS side-effect
imports (Vite, Astro) is required. Components with a portal (Dialog, Drawer) render nothing on the server and mount after hydration.

## Components

button (Button, IconButton), tag, card, input, textarea, select, field, segmented, checkbox, radio, toggle, dialog, drawer, tabs, table
(Table, Th, Td), toast (ToastProvider, useToast), tooltip, menu, avatar, status-dot, uptime-bars, sparkline, progress, code-block,
empty-state, banner, kpi-card, timeline-row, code-input, password-meter, shell (Sidebar, SidebarItem, IconRail, IconRailItem, TopBar,
BottomActions). `internal/` is not public.

## Rules the kit keeps

- Healthy is neutral and quiet; a problem uses the accent as a line, a dot, an outline or a glow, never a large fill.
- Focus ring: 2px accent, offset 2px (`tokens/base.css`). Disabled: opacity .45.
- State is never colour alone: status dots and uptime bars differ by shape, errors carry an icon, toggles have a knob position, the
  password meter and the status dot carry a text value for assistive technology.
- Motion (pulse, toast, progress, spinner) stops under `prefers-reduced-motion` (global rule in `tokens/base.css` plus local ones).
- Touch targets: `size="touch"` is 44px, `size="lg"` is 48px (sticky mobile actions), the icon rail item is 44x44.
- `tokens/tokens.css` copies the handoff values; `tokens/tokens.test.ts` pins them and checks WCAG AA contrast of the prescribed pairs
  (the pairs that fail in the handoff are listed there as `KNOWN_FAILURES`, not "fixed").
- Extra tokens not in the handoff: `--glow-problem` and `--glow-dot` (README "Тени"), `--font-mono`.

## Tests

Vitest + Testing Library + jsdom. They check semantics, keyboard, ARIA, state logic, SSR and CSS rules as text. They do NOT verify
how anything looks in a real browser (layout, colours, focus ring rendering, animations): that needs a browser check against the
screenshots.

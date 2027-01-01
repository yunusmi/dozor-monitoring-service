# T-537 · DZ-25

Use design_handoffs/design_handoff_dozor/LOADER.md, Y1–Y7. No changes to the demo entry or main.tsx. Integrate both web builds through the common HTML shell. Local preview port 5237.

## Owns

- packages/ui/src/loader/**
- apps/web/index.html
- apps/site/src/layouts/Base.astro
- apps/status/src/layouts/Base.astro
- apps/status/src/middleware.ts
- apps/site/src/components/Landing.astro
- apps/web/src/app/build/csp.ts
- apps/web/src/app/build/build.test.ts
- apps/status/src/pages/**/index.astro
- apps/status/src/lib/loader.ts
- apps/status/src/lib/loader.test.ts
- apps/site/src/i18n/i18n.test.ts

## Acceptance

- the addresses, captions and durations match the table in LOADER.md, ru and en
- once per visit
- a click, tap, Esc or Enter skips it
- a direct link to an incident has no minimum time: the screen opens as soon as it is loaded
- no loader on get.dozor.run, or on a status page with an incident or maintenance
- a customer's own domain follows the same rules as status.dozor.run
- the status page still runs no script and its CSP is not loosened
- the panel keeps exactly one inline script
- with reduced motion or a blocked storage the page is never left covered
- a failed start of the panel shows its error screen, not the loader
- LCP and INP of the landing are measured before and after

## Checks

Build site, web, static demo and status. Test timing, skip, reduced motion, errors and status exclusions. Check diff against main and run gate.

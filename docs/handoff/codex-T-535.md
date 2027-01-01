# T-535 · DZ-27

Site: the landing in main gets the new wording, an alert for the person on call at 14:12 instead of waking somebody at night

Read AGENTS.md, CLAUDE.md and LANDING_UPDATE.md in design_handoffs/dozor-handoff-2027-01-01/repo/design_handoffs/design_handoff_dozor/.

## Owns

- apps/site/src/components/Landing.astro
- apps/site/src/i18n/ru.ts
- apps/site/src/i18n/en.ts
- apps/site/src/i18n/i18n.test.ts

## Acceptance

- every key of LANDING_UPDATE.md has the new text, ru and en
- the new question about an outage at night is before the one about the stores
- no 03:1x time is left on the landing
- wrapping of the first heading is checked at 1280 and 390, ru and en
- site tests and build pass

## Checks

Run affected tests and verify both languages. Build site and check heading at 1280 and 390 px, local preview port 5235 only. Run check-diff against main. Local commits only.

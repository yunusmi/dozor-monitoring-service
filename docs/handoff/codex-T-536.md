# T-536 · DZ-24

Tone: Dozor sends an alert to the person on call instead of waking somebody (panel, apps, README)

Read AGENTS.md, CLAUDE.md and TONE.md in design_handoffs/dozor-handoff-2027-01-01/repo/design_handoffs/design_handoff_dozor/.

## Owns

- apps/web/src/features/policies/messages.ts
- apps/web/src/features/maintenance/messages.ts
- apps/web/src/features/states/messages.ts
- apps/ios/Core/Resources/**
- apps/android/app/src/main/res/**
- README.md
- apps/web/src/features/states/states.test.tsx
- apps/web/src/features/policies/policies.test.tsx
- apps/web/src/features/maintenance/maintenance.test.tsx

## Acceptance

- every string of the table in TONE.md is replaced, ru and en
- the wording about waking stays only where TONE.md allows it
- identifiers, the database column wake and API names are not renamed
- tests that check the texts are updated

## Checks

Run affected tests and verify both languages. Check resource syntax and preserved night exceptions. Run check-diff against main. Local commits only.

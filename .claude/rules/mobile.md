---
paths:
  - "apps/ios/**"
  - "apps/android/**"
---

# Mobile rules

- Debug builds talk to a LOCAL backend only (Android emulator: `10.0.2.2`; iOS simulator: `localhost`).
- Never commit signing keys, keystores, provisioning profiles or API secrets.
- Server API compatibility: old app versions in the stores must keep working - additive changes only.
- Build/test commands: added by T-100 (iOS) and T-110 (Android).
- Verify on a simulator/emulator via skill `qa-live`.

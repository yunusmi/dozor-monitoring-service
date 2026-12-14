# Heartbeat receiver (T-074)

`POST /api/v1/heartbeat/{token}[/start|/finish|/fail]`: no login, the secret is the path. One `heartbeat_runs` row per signal; the worker
sweep (`apps/worker/src/checks/heartbeat`) judges the runs and writes the results, the incident engine sees them there (T-191).

- Everything that is not a working token (malformed, unknown, deleted, replaced) is one 404 `not_found`.
- Locks of a signal: the company row `FOR KEY SHARE`, then the check row `FOR KEY SHARE`, then the insert (backend.md).
- Limits (`limits.ts`, Q-72 open): per address (600/min, IPv6 by /64, before the lookup) and per check (120/min). A refused ping (429) is
  never recorded, so a job whose signals are all refused is reported as a missed heartbeat.
  **Risk:** customers behind one NAT or proxy share the address window; behind a proxy list it in TRUSTED_PROXIES or the whole proxy is
  one address. Raise `address` in `heartbeatModule(rules)` for such a deployment.
- The ping URL is shown again by `GET /api/v1/checks/{id}/heartbeat-url` of the checks module (T-209: people who may change the check,
  audited without the token); no answer of a check carries the token.
- Not here: `/hb/{token}` (Q-05), retention of `heartbeat_runs`.

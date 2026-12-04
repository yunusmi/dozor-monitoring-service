# admin: the operator side of Dozor (T-086, Q4 health, Q5 super-admin)

What is here, tested without routes:

| File | What |
|---|---|
| `operator.ts` | The operator principal: a separate credential `dz_op_<43 base64url>`, checked by SHA-256 against a registry of operators (constant-time, every entry). `requireOperator` lets through only a principal made from such a credential: a person of any company role, an API token or a forged `{kind:'operator'}` gets `not_found`. Nothing reads memberships. |
| `abuse.ts` | Suspicious sign-ups (BUSINESS_LOGIC 12): `flagSignup(signals, thresholds)` gives `many_companies_same_address`, `check_burst`, `port_scan`; malformed signals give `signals_invalid` (never "clean"). Thresholds have no defaults (open). Sign-ups are grouped by the key of the address rate limit (IPv4, IPv6 /64). A flag marks, it never blocks. |
| `health.ts` | Q4: `collectHealth(probes, timeoutMs)` runs the probes of the parts side by side, one time limit, each reduced to `ok/degraded/down/unknown` and a fixed code; no error text, address or host of a probe reaches the answer. |

## Why there are no routes yet (outside the owns of T-086)

1. **Foundation** (`apps/api/src/app`, `packages/contracts/src/common/endpoint.ts`): no `operator` auth way (`AuthMethod`), no
   `operator` kind in `Principal` / `PRINCIPAL_OF` / `callerKey` / `actorOf`, and `RequestPipeline.#target` has no scope for an
   operator (it must be none of tenant/account: a separate, reviewed one). `OperatorAuthenticator` here is written to become that
   authenticator.
2. **Database** (`packages/database`):
   - an operators registry (or Q-24 answered: where operator credentials live; today the server gets only `DATABASE_URL` and the
     encryption key);
   - `operator_audit_log` (global, append-only: operator id, action, object type/id, org id or null, diff, at): `audit_log` needs an
     org and a company actor, so "every operator action is audited" has no table;
   - cross-company reads for the Q5 list (companies, members, checks, incidents per 30 days, region, state) and the Q5 KPIs: the API
     role `dozor_app` sees one company per transaction (RLS); the operator needs a reviewed path (SECURITY DEFINER views/functions
     returning aggregates only, or a separate role), never BYPASSRLS in the API;
   - sign-up signals: the address of the request that created a company (`orgs` has none; `sessions.ip` is per account) and a
     `signup_flags` / `abuse_flags` table the panel reads.
3. **Health probes** (Q4): the queue depths and workers are the worker's (RabbitMQ, Redis); backups and disk are of the host. A probe
   per part must be provided by whoever sees it (worker heartbeat rows, a management API), then `collectHealth` serves them.

# domains: confirmed ownership of domains and the limits of unconfirmed ones (T-086, BUSINESS_LOGIC 12)

| Endpoint (local descriptors, TODO-contracts) | Who | What |
|---|---|---|
| `GET /api/v1/domains` | `view` | the domains of the company, confirmed or not, with the instructions |
| `POST /api/v1/domains {domain, method: dns\|file}` | `org.settings` (open) | a challenge for a TXT record `_dozor-verification.<domain>` or a file `https://<domain>/.well-known/dozor-verification.txt`, both `dozor-verification=<challenge>` |
| `POST /api/v1/domains/{id}/verify` | `org.settings` | looks now: `verified`, `not_found`, `unreachable`; 429 with Retry-After within the cooldown |
| `DELETE /api/v1/domains/{id}` | `org.settings` | forgets the domain |

All are audited (`objectType: domain`, without the challenge). At most 100 domains per company; a domain once per company (two
companies may confirm the same one, each with its own challenge).

- Names (`name.ts`): public DNS names only; IPs in any spelling, single labels, ports, paths, wildcards and special-use/internal TLDs
  (`local`, `internal`, `localhost`, `arpa`, `test`, `onion`, ...) are refused before anything is resolved.
- Look-up (`verifier.ts`): SSRF-safe. DNS: a TXT query through a fresh c-ares resolver, only compared. File: the HTTP checker of
  `@dozor/checkers` with a public-only policy, port 443, https, no redirects, 1 KiB body, `hideForbiddenNames`; the answer is one word,
  never an address, status, body or error text. Tests: `module.ts` exports `domainsModule(verifier)`.
- Limits (`limits.ts`): for the checks module (T-166): `enforceUnverifiedDomainLimits(tenant, {host, intervalSeconds,
  existingUnverifiedChecks})` in the transaction of a cloud check change; the count of the other unconfirmed checks is the caller's
  (`isHostVerified`).

Open questions as parameters (one place each): Q-06 limits `UNVERIFIED_DOMAIN_LIMITS` (300 s, 20); Q-67 and coverage `DOMAIN_RULES`
(no IDN; DNS covers subdomains, a file only its host); `VERIFY_POLICY` (cooldown 30 s, a proof that is gone revokes);
`PROBE_SETTINGS` (5 s, `denyCidrs` of Dozor itself empty until Q-24); `DOMAINS_MANAGE` (owner and admin); `MAX_DOMAINS` 100.

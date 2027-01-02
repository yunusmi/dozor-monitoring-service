# overview (API)

GET /overview?env= feeds the web A1 (T-038 first, T-342 the blocks A1 still needed). Contract: `@dozor/contracts/services`
(`overviewGet`, `Overview`).

```
GET /overview?env= → {as_of, env_id, truncated, services[], open_incidents[], kpis{}}       services.view (objects)
```

- **Scope.** The environments in view are the asked one, else every one in the caller's scope; an environment outside the scope is
  `not_found`. Every figure comes from the environments shown (Q-51); a limited member sees an incident, a cause and a service only
  through `objectView`.
- **Bounded.** Services are sorted by name and cut at `MAX_OVERVIEW_SERVICES` (`truncated`), the banner at `MAX_OVERVIEW_INCIDENTS`.
  Every reader is one query over all services shown (no N+1); services named by incidents or causes are read once, together.
- **Blocks.** Per service: state, uptime (30 days), p95 (24 hours), `check_kinds`, cloud `regions`, `agents`, and 90 UTC day states
  (grouping into bars is the client's; computed from the current checks, so deleting a check changes past days). Banner: title,
  acked at/by/name, probable cause (`grouped_into`; named only when the root incident is of an environment shown and its service
  is visible). KPIs: also `checks_total`,
  `mtta`, `ssl_expiring`, `slo_target`.
- **SV1/SV2 (T-553).** Per service also `ssl_days_left` (whole days of the certificate that expires first, negative once expired),
  `usual_ms` (median) and `slow_ms` (p95) of the last 7 UTC days (`USUAL_WINDOW_DAYS`). The latency is one statement for every
  service: the daily histograms are added up per service and bucket in the database, only buckets with answers come back (days, not
  hours: 1 s instead of 16 s on 1000 services, 3000 checks, two environments). The list of services needs no other request; the
  fields are optional in the contract for answers of older servers.
- **Certificates (T-565).** `ssl_expiring` and `ssl_days_left` come from the newest raw result with a readable chain per (SSL check,
  environment), read through `check_results_of_org`, and only if it is at most 48 hours old (DECISIONS 2027-01-02): an older one or none
  makes the days unknown (`null`, not counted). The security-barrier view hands rows up unordered, so an ordered LIMIT 1 over 30 days
  sorted every result of each pair (135.7 s on 1000 services, T-553 query plan). So `readCertificates` asks the same LIMIT 1 over
  growing windows (`CERTIFICATE_WINDOWS`: 2 min, 15 min, 2 h, 1 day 1 h, 48 h), and `COALESCE` stops at the first window with a chain.
  Each window is an index range of `check_results_check_idx` in the chunks its bound leaves. Days are counted from the earliest
  `details.chain[*].valid_to` with the core `sslDaysLeft`.
- **Interim parameters** (`params.ts`, open questions): MTTA over 30 days without maintenance incidents (Q-37); certificates expiring
  within 14 days counted from the last result not older than 30 days (`sslResultMaxAgeDays`; the 48 h lookback above is stricter);
  SLO target the strictest of the services shown; agent names hidden from limited members (Q-57); day states per
  `services/read-params.ts` (Q-33).

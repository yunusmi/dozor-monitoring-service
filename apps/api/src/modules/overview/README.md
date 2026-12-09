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
- **Interim parameters** (`params.ts`, open questions): MTTA over 30 days without maintenance incidents (Q-37); certificates expiring
  within 14 days counted from the last result not older than 30 days; SLO target the strictest of the services shown; agent names
  hidden from limited members (Q-57); day states per `services/read-params.ts` (Q-33).

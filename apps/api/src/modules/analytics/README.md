# Analytics (I2)

`GET /api/v1/analytics?period=30d` gives the numbers. `GET /api/v1/analytics/records?from&to` gives the raw rows of a range, so the web
screen can compute with `@dozor/core/slo` itself. Both answer a member or an API token with `metrics:read` (action `analytics.view`).
Every row, count and name comes only from the incidents of the environments the caller may see. Archived environments are left out
for everybody.

## On-call load (T-380)

**The record.** `incident_pages` (migration 0004-16) has one row per person and page.

- It is written by the notifier's fan-out (`apps/worker/src/notifier/core/pages.ts`), in the same transaction as the deliveries of an
  incident message.
- A page is an incident message whose audience is in `PAGE_AUDIENCES`: `step0`, `repeat`, `escalation`, `incident` or `admins`.
  - A `recovery` is the all-clear, not a call, and is not recorded.
  - A `round_invalid` page has no incident and is not recorded.
- A person is paged when the fan-out planned at least one personal delivery for them. Company channels (a webhook, a chat of the
  company, an address list) name nobody.
- `at` is when the first of that person's deliveries was due. A step that waits for the end of quiet hours is therefore not a night page.
- The key is (company, message, person). A fan-out that runs again writes nothing new.
- A row holds ids and a time only.
- The rows go with their incident, with their company, and with the person's membership. A member who leaves takes their pages along.

**What the two endpoints give.**

- `GET /analytics` `oncall_load`: one entry per person paged in the period, most first.
  - `incidents` is the number of distinct incidents they were paged about in the period. The first notice, its repeats and the
    escalation steps of one incident count once (owner, 2026-12-21).
  - The count is made by core `computeAnalytics` over the first page per person and incident in the period (`firstPagePerIncident`).
  - `minutes` is not given: nothing records the time spent.
  - The list is never null any more; a period without pages is `[]`.
- `GET /analytics/records` `pages`: every page of the range as it is (`{user_id, at}`, repeats included, oldest first). The screen
  counts the pages («вызовы») and the night pages («ночью») of the mockup from them. The paged people are in `names.users`.
- Both are filtered like the incidents:
  - by the environment of the paged incident;
  - archived environments left out;
  - a page about an incident grouped into another one still counts.
- More rows than one answer holds is `limit_reached`, never a count made from a part.

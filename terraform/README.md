# Terraform provider of Dozor (T-324)

A Go module (`github.com/yunusmi/dozor-monitoring-service/terraform`) with the Terraform provider of spec Q2, written with
`hashicorp/terraform-plugin-framework` (owner answer Q-119). It manages what an **API token** of a company can manage today:
the resources of the `x-dozor-terraform` map of the public OpenAPI document (`GET /api/v1/openapi.json`, packages/openapi) whose
operations are token-callable.

| Resource | API operations | Token scope |
|---|---|---|
| `dozor_service` | services.create, get, update, delete, setEnv, setDeps | `services:write` |
| `dozor_check` | checks.create, get, update, delete | `checks:write` |

## Configuration

```hcl
terraform {
  required_providers {
    dozor = { source = "dozor/dozor" } # provisional address, see "Open points"
  }
}

provider "dozor" {
  # endpoint  = "https://app.dozor.run"   # or DOZOR_ENDPOINT; the origin of the region of the company, no path
  # api_token = var.dozor_token       # or DOZOR_API_TOKEN (preferred: a value here ends up in plans)
}

resource "dozor_service" "auth" {
  name = "auth"
  type = "http"
}

resource "dozor_service" "gateway" {
  name       = "gateway"
  type       = "http"
  owner_team = "Backend"

  envs = {
    "0190a5b0-0000-7000-8000-0000000000e1" = { base_url = "https://gateway.padelapp.club" }                 # production
    "0190a5b0-0000-7000-8000-0000000000e2" = { base_url = "https://stage.gateway.padelapp.club", enabled = false } # staging
  }

  depends_on_services = [dozor_service.auth.id]
}

resource "dozor_check" "push_health" {
  service_id = dozor_service.gateway.id
  kind       = "http"
  config = jsonencode({
    method = "GET"
    path   = "/push-api/health"
    expect = { status = 200, json_path = "$.status", equals = "ok" }
  })
  interval_s = 30
  run_from   = ["fra", "hel", "msk"]
}
```

- `endpoint`: https, or plain http only on a loopback host (a token must not cross a network in clear text); an origin only, the
  provider adds `/api/v1`. Default `https://app.dozor.run`.
- `api_token`: sensitive; a token with control characters or spaces is refused before anything is sent. The token is never part of
  an error or a log line of the provider.
- Calls are retried (4 attempts) on 429, 502, 503, 504, `idempotency_in_progress` and transport errors, honouring `Retry-After`
  (capped at 30 s). Every create sends one `Idempotency-Key`, the same on each attempt, so a lost answer never creates a second
  object. An answer is read up to 4 MiB.

## Decisions

**`dozor_check`, not `dozor_http_check`.** The mockup of Q2 shows a typed `dozor_http_check`. The provider has ONE resource for
all eleven kinds, with `kind` and `config` (the config object of the kind as JSON, `jsonencode(...)`), because:
1. the API has one check object (a union by `kind`, contract `Check`) on one set of endpoints; one resource maps it one to one;
2. the config rules live in the zod contracts (about sixty refinements: header names, secret references, CIDR families, flap order)
   and the API is their only judge; typed resources would copy them into Go and drift with every contract change, while
   `config` passes them through and the API error names the field;
3. a new kind or config field of the API (additive) works without a provider release;
4. it is the name the `x-dozor-terraform` map of T-094 uses.
Typed per-kind resources (`dozor_http_check` as in the mockup) can be added later as thin, additive wrappers over the same calls.

**`managed_by`.** Every service the provider creates or changes carries `managed_by = "terraform"` (the panel shows "managed by
Terraform"). The attribute is computed and always planned as `"terraform"`: a mark removed by hand shows as a change back in the
next plan and is put back on apply, and an apply after which the API does not hold the mark fails. Enforcement by the provider only:
the API keeps the field a plain marker (see "Not done").

**What a resource manages.**
- `envs` of a service: only the environments listed (keyed by environment id). An environment removed from the map is switched
  off (`enabled = false`; its `base_url` is kept as the API holds it) with a warning: the API has no way to remove an
  environment from a service. **Removing a key switches the service off there.** After an import every environment of the
  service is in the state: list them all in the configuration, or the first apply switches the unlisted ones off.
- `depends_on_services`: the manual dependency edges. Edges Dozor found by traffic are always kept (their confirmation untouched);
  a traffic edge listed here stays a traffic edge. Null (the attribute absent) means "not managed"; removing the attribute removes
  the manual edges it managed.
- A check `config` is kept as written. The API fills in the defaults of a kind (ssl `port` 443, `warn_days` 14, ...); the provider
  remembers the config the API stored after each apply (private state) and reports drift only when THAT changes (an edit in the
  panel). A config that only differs in key order, spacing or the spelling of numbers is no change.
- `interval_s`, `timeout_ms`, `severity`, `flap_n`, `flap_m`, `min_locations` left out take the defaults of the API. Removing one
  later keeps the last value: set it explicitly to change it back. A `heartbeat` must not set the probe fields or `run_from`.
- SSL checks the API adds by itself (one per https host, when an HTTP check is created or a service gets an https address) are not
  managed by Terraform: they do not appear in the plan, and the provider never deletes them.
- Import: `terraform import dozor_service.x <id>` takes every environment and manual edge of the service; `dozor_check` takes the
  stored config (the first apply then writes the configuration's config once).

## Gaps: not token-callable yet

The other resources of Q2 are in the `x-dozor-terraform` map but their endpoints accept only a person (cookie session or mobile
bearer), not an API token, so the provider does not offer them. The API auth rules are not changed by T-324.

| Resource | Endpoints today (none token-callable) | Also missing in the contracts |
|---|---|---|
| `dozor_environment` | environments.list, create, copy | update and delete exist only as module descriptors of the API (TODO-contracts) |
| `dozor_alert_route` | routes.get, routes.put (one document per company) | none |
| `dozor_channel` | channels.list, create, update, delete, test | no single-channel read |
| `dozor_status_page` | statusPages.list, create, update, verifyDomain, preview | no delete, no single-page read |
| `dozor_maintenance` | maintenance.list, create | no update, delete or single read |

Consequences for users now: environment ids for `envs` and `env_ids` are copied from the panel (no token-callable environment
list, so there is no data source either).

## Build and test

```sh
cd terraform
go vet ./...
go test ./...
# contract test against the public OpenAPI document (needs Node and pnpm install at the repository root):
node --experimental-strip-types ../packages/openapi/src/write/cli.ts --audience public --out /tmp/openapi.json
DOZOR_OPENAPI_DOCUMENT=/tmp/openapi.json go test -tags contract ./...
go build -ldflags "-X main.version=0.1.0" -o terraform-provider-dozor .
```

- `internal/client`: the HTTP client (auth header, retries, idempotency keys, error shape, limits), tested with `httptest`.
- `internal/provider`: the provider and the resources, tested through the real protocol server of the framework
  (`providerserver`) with a small stand-in of Terraform core (`harness_test.go`: validate, proposed new state, plan, apply,
  refresh, import) against an in-memory stand-in of the API (`fakeapi_test.go`). No terraform binary is needed.
- `contract_test.go` (build tag `contract`): every call is a token-callable operation of the generated public document, bodies
  send only keys of the strict request schemas, answers have what the provider reads, the offered resources are the
  token-callable ones of the map and every gap is documented here.
- Acceptance tests with `terraform-plugin-testing` (a real `terraform` binary against a local API) are not written yet: no
  terraform CLI on the development machine.

## Open points

- Registry address: `registry.terraform.io/dozor/dozor` in `main.go` is provisional (namespace not decided).
- managed_by enforced by the API (refusing changes of a marked service from the panel, or a different mark) is not done here: it
  needs a product rule and the services module of the API.
- The `x-dozor-terraform` map (packages/openapi) does not list `checks.get` (the provider uses it) and `channels.delete`.

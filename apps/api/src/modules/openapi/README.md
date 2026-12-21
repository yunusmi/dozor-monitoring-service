# openapi (T-324)

Serves the OpenAPI 3.1 documents that `@dozor/openapi` generates from the zod contracts (never written by hand, never read from a
file). Both are built once when the module is created (a few hundred milliseconds at start, not on the path of a request) and
answered as they are; nothing is read from the database or the request.

| Route | Who | What |
|---|---|---|
| `GET /api/v1/openapi.json` (`openapi.get`) | anyone, no credentials | the public document: the endpoints an API token can call, with the `x-dozor-terraform` map of the provider in `terraform/` |
| `GET /api/v1/openapi/full.json` (`openapi.full`) | a signed-in person (cookie session or mobile bearer; no company needed, `minRole: 'user'`) | the whole API: sessions, mobile, agent, public status endpoints, roles and field roles |

Decision (T-324): the public document is the contract integrators and the Terraform provider are written against and describes
only what a stranger could find by calling the API, so it needs no credentials. The full one describes the clients of the product,
not the integration surface: it needs a person; an API token is refused (401), it can call only what the public document lists.

The descriptors live in `descriptors.ts` (TODO-contracts: move them to `@dozor/contracts` with their endpoint-table rows). Their
response schema checks only the top of the document (`openapi`, `info`, `paths`): the document is checked where it is built, and a
deep schema would parse 100 KB on every request.

`servers` of both documents is `<PUBLIC_URL>/api/v1` (PUBLIC_URL as the auth settings read it: https, or http on loopback, an origin
only; a wrong one fails the start), else `https://dozor.dev/api/v1`. Never the Host header of a request.

## Tests

`openapi.test.ts`: who gets which document, the served one equals the generated one for the origin, the origin rules, and that every
operation of the public document is a route of the real module tree with the same method, path and an `api_token` auth entry.

## Not done

- `incidents.postmortem.draft` is in the contracts (token-callable) and so in the public document, but no module routes it yet
  (T-235): the API answers 404. The test lists it exactly; building it, or a new unrouted operation, fails the test.
- No cache headers (`ETag`, `Cache-Control`): the pipeline sends none for a route; the document changes only with a release.

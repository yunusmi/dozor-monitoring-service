# Cloud checks of the worker: the network

A cloud check runs in an isolated thread (`../runner`) under the **network profile** of its task (`rules.ts` `NetworkProfile`):
public addresses only, names of forbidden addresses look like names that do not exist, https and host names only.

## Deploy: resolvers and Dozor's own addresses (T-355)

Every name a customer gives is resolved through **public resolvers**, never the resolver of the worker machine (it knows internal
names, answers split horizon, and its timing tells which internal names exist), and **Dozor's own addresses are refused** like
private ones. This covers:

- cloud checks: HTTP, SSL, DNS and TCP checkers (`execute.ts`), the data and infrastructure checkers through `network.ts` `CloudGate`;
- the re-verification of confirmed domains (`../domains/probe.ts`): the TXT proof, the file, the host look-up;
- webhook deliveries of the notifier (`../worker.ts` `webhookDnsOf`).

The settings are the API's (`@dozor/checkers/cloud` `cloudProbeSettings`; one implementation for both, the API's
`modules/checks/probe.ts` wraps it). Set the same values on the API and on every worker:

| Variable | Meaning |
|---|---|
| `CLOUD_PROBE_DENY_CIDRS` | Networks of Dozor itself never reached although public: its public and load-balancer addresses, a NAT64 prefix of its network. Comma separated CIDRs, at most 256. **Required when `NODE_ENV=production`**: the worker does not start without it (`ConfigError`), as the API. Added to `DOMAIN_REVERIFY_DENY_CIDRS` and `NOTIFIER_WEBHOOK_DENY_CIDRS`. |
| `CLOUD_PROBE_RESOLVERS` | The public resolvers, tried in order: `ip`, `ip:port`, `[ipv6]:port` (a bare IPv6 address is port 53), comma separated, at most 4. Each must be public and outside `CLOUD_PROBE_DENY_CIDRS` (a resolver of Dozor's own network would answer its internal names). Unset: `1.1.1.1` and `1.0.0.1`. |

A malformed value stops the start; the message names the variable, never the value. `loadConfig` reads them into
`WorkerConfig.cloudProbe`; `runner/index.ts` `checkRunner` turns them into the profile (`rules.ts` `cloudNetwork`) that crosses into
the thread with every task (the thread has no environment). A profile without `resolvers` (tests, older profiles) uses the default
public resolvers, never the machine.

What is not changed: a DNS check that names its own resolver asks exactly that one, after the policy allowed its address (a
resolver inside the deny list is refused like a private one). A DNS check without a resolver asks the cloud default of `rules.ts`
(`dnsResolver`, 1.1.1.1).

### Time of a look-up

- With several resolvers, each attempt gets its **share** of the time left (the rest divided by the resolvers not yet asked), so a
  silent first resolver leaves time for the next one. A resolver that fails fast (SERVFAIL, refused) leaves the rest of its share to
  the next ones; after "no such name" (NXDOMAIN, NODATA) nobody else is asked. Consequence: **with two resolvers the first one gets
  only half of the time**; a slow but working first resolver times out earlier than before and the second one answers.
- The c-ares transport of the checkers (`nodeDnsTransport`) now ends every query at its `timeoutMs` (ETIMEOUT), whatever c-ares
  does: its three tries with their doubling fit into the time (first try `timeoutMs / 7`, at least 50 ms). This holds for **every**
  user of that transport: the agent (`apps/agent`) and DNS checks with an explicit resolver too. Before, a silent server could hold
  a query up to about 2.3 times its time-out unless the caller's own signal ended it.

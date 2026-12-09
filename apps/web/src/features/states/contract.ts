// The one file of this feature that imports @dozor/contracts (agents, secrets): the signals of the X8 banners (contracts-boundary.test.ts).
import { Agent } from '@dozor/contracts/agents';
import { list, toClient } from '@dozor/contracts/common';
import { Secret } from '@dozor/contracts/secrets';

/** The longest lists of the contract (`agentsList`, `secretsList`). */
const MAX_AGENTS = 1000;
const MAX_SECRETS = 1000;
const CLIENT_AGENTS = toClient(list(Agent, MAX_AGENTS));
const CLIENT_SECRETS = toClient(list(Secret, MAX_SECRETS));

/** `GET /agents` as the tolerant client schema reads it; null when the answer does not match the contract. */
export function parseAgentsAnswer(raw: unknown) {
  const parsed = CLIENT_AGENTS.safeParse(raw);
  return parsed.success ? parsed.data.slice(0, MAX_AGENTS) : null;
}

/** `GET /secrets` (names, types, `used_by`, `ca_expires_at`; never a value); null when the answer does not match the contract. */
export function parseSecretsAnswer(raw: unknown) {
  const parsed = CLIENT_SECRETS.safeParse(raw);
  return parsed.success ? parsed.data.slice(0, MAX_SECRETS) : null;
}

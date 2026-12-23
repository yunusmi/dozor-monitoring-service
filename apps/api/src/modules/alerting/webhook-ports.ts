// The ports a webhook test may reach (T-450, found in the T-121 review): the same NOTIFIER_WEBHOOK_PORTS as the deliveries of the
// worker, so a webhook the worker delivers to is not refused by its test, and one the worker refuses is not reached by the test either.
// KEEP IN STEP with apps/worker/src/config.ts (`ports`, `list`): the same syntax, bounds and default. The worker's parser is not shared
// (it lives in the worker's config), so this is the minimal copy; the messages name the variable and the rule, never the value.
import type { NetworkPolicySpec, PortRule } from '@dozor/checkers/cloud';

/** What the tester gives the network policy of the checkers: 'any' or a list of ports and ranges. */
export type WebhookPorts = NetworkPolicySpec['ports'];

/** The worker's default (CLOUD_POLICY.ports of apps/worker/src/checks/rules.ts): any port, as the cloud checks. */
export const WEBHOOK_PORTS_DEFAULT: WebhookPorts = 'any';

/** The bounds of a list variable of the worker (MAX_LIST_LENGTH, MAX_LIST_ITEMS of apps/worker/src/config.ts). */
const MAX_LIST_LENGTH = 4_096;
const MAX_LIST_ITEMS = 256;

const NAME = 'NOTIFIER_WEBHOOK_PORTS';

function port(text: string): number {
  const value = /^\d{1,5}$/.test(text) ? Number(text) : Number.NaN;
  if (!Number.isInteger(value) || value < 1 || value > 65_535) throw new TypeError(`${NAME}: ports are 1..65535`);
  return value;
}

/**
 * NOTIFIER_WEBHOOK_PORTS: 'any' (also when absent or blank) or a comma-separated list of ports and ranges ('443, 8000-8100'). Anything
 * else (an empty item, a port outside 1..65535, a range from the higher port to the lower one, a list too long) refuses to start.
 */
export function webhookPortsFromEnv(env: Readonly<Record<string, string | undefined>>): WebhookPorts {
  const value = env[NAME];
  if (value === undefined || value.trim() === '') return WEBHOOK_PORTS_DEFAULT;
  if (value.trim() === 'any') return 'any';
  if (value.length > MAX_LIST_LENGTH) throw new TypeError(`${NAME}: longer than ${MAX_LIST_LENGTH} characters`);
  const items = value.split(',').map((item) => item.trim());
  if (items.length > MAX_LIST_ITEMS) throw new TypeError(`${NAME}: more than ${MAX_LIST_ITEMS} items`);
  if (items.some((item) => item === '')) throw new TypeError(`${NAME}: empty item`);
  return items.map((item): PortRule => {
    const range = /^(\d+)-(\d+)$/.exec(item);
    if (range === null) return port(item);
    const from = port(range[1] ?? '');
    const to = port(range[2] ?? '');
    if (from > to) throw new TypeError(`${NAME}: a range goes from the lower port to the higher one`);
    return [from, to];
  });
}

/** A list of the ports longer than this is not spelled out in the refusal (the `error` of the answer is at most 1000 characters). */
const MAX_NAMED_PORTS_CHARS = 120;

/**
 * The refusal of a webhook test whose address is not allowed, naming the ports of `ports`: with 'any' no port; with exactly 443 the
 * sentence the API gave before T-450 (the web knows it); otherwise the list, or "the allowed ports" when it is too long to name.
 */
export function webhookRefusal(ports: WebhookPorts): string {
  if (ports === 'any') return 'the address of the webhook is not allowed for a test (https to a public address only)';
  const named = ports.map((rule) => (typeof rule === 'number' ? String(rule) : `${rule[0]}-${rule[1]}`)).join(', ');
  const single = ports.length === 1 && typeof ports[0] === 'number';
  const where = named.length > MAX_NAMED_PORTS_CHARS ? 'on the allowed ports' : single ? `on port ${named}` : `on ports ${named}`;
  return `the address of the webhook is not allowed for a test (https ${where} to a public address only)`;
}

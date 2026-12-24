// The address a company was created from (T-461; Q-98, T-197): written by POST /orgs in the transaction that creates the company, read
// only by the aggregates of the operator panel (dozor_stats), deleted after 90 days by the worker janitor. The FULL address is stored;
// IPv6 is grouped by its /64 only when it is read (statsSignupSignals, admin/abuse.ts).
import { isIPv4, isIPv6 } from 'node:net';
import { recordSignup, signupAddress } from '@dozor/database/models/operator';
import type { Logger } from '../../app/index.ts';
import { type AddressedRequest, requestAddress } from '../../app/rate-limit.ts';

/** Longer than any address with a zone id: nothing longer is parsed. */
const MAX_REMOTE_LENGTH = 100;

/** `::ffff:hhhh:hhhh`, the form the URL parser gives an IPv4-mapped IPv6 address in any spelling. */
const MAPPED_HEX = /^::ffff:([0-9a-f]{1,4}):([0-9a-f]{1,4})$/;

/**
 * The address of the client as it is stored, or null when the request names none that can be stored.
 * The client is the one the address limit of the foundation sees (`requestAddress`: Express `request.ip`, which follows TRUSTED_PROXIES,
 * else the socket). An IPv6 zone id (`fe80::1%eth0`) is dropped: the column type inet refuses it, and a refusal would roll the company
 * back. An IPv4-mapped IPv6 address in any spelling (`::ffff:1.2.3.4`, `::ffff:102:304`, `0:0:0:0:0:ffff:1.2.3.4`) becomes the IPv4
 * address: the CHECK of org_signups refuses the mapped form, so one address never has two keys.
 */
export function creationAddress(request: AddressedRequest): string | null {
  const remote = requestAddress(request);
  if (typeof remote !== 'string' || remote === '' || remote.length > MAX_REMOTE_LENGTH) return null;
  const [address = '', zone] = remote.split('%', 2);
  if (isIPv4(address)) return zone === undefined ? signupAddress(address) : null;
  if (!isIPv6(address)) return null;
  let canonical: string;
  try {
    canonical = new URL(`http://[${address}]/`).hostname.slice(1, -1);
  } catch {
    return null;
  }
  const mapped = MAPPED_HEX.exec(canonical);
  if (mapped !== null) {
    const hi = Number.parseInt(mapped[1] ?? '', 16);
    const lo = Number.parseInt(mapped[2] ?? '', 16);
    return signupAddress(`${String(hi >> 8)}.${String(hi & 0xff)}.${String(lo >> 8)}.${String(lo & 0xff)}`);
  }
  return signupAddress(canonical);
}

/**
 * Records the address of the client in the scope of the new company (the transaction that creates it, right after its row). A request
 * without a usable address still creates the company: nothing is written and `orgs.signup_address_unknown` is logged with the company id
 * only, never the address. Returns whether a row was written.
 */
export async function recordCreationAddress(
  scope: Parameters<typeof recordSignup>[0],
  request: AddressedRequest,
  logger: Pick<Logger, 'warn'>,
): Promise<boolean> {
  const address = creationAddress(request);
  if (address === null) {
    logger.warn('orgs.signup_address_unknown', { orgId: scope.orgId });
    return false;
  }
  await recordSignup(scope, address);
  return true;
}

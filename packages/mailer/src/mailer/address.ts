// Addresses are checked, never cleaned: a value that is not exactly one plain ASCII mailbox is refused.
// Deliberately stricter than RFC 5322: no quoted local parts, comments, groups, display names, several mailboxes, address
// literals, source routes (`%`, `!`), non-ASCII (IDN must be given as punycode `xn--` labels), and nothing that looks like an
// encoded word (`=?`).

export const MAX_ADDRESS_LENGTH = 254;
const MAX_LOCAL_LENGTH = 64;

const LOCAL = /^[A-Za-z0-9](?:[A-Za-z0-9._+-]*[A-Za-z0-9_+])?$/;
const LABEL = /^[A-Za-z0-9](?:[A-Za-z0-9-]{0,61}[A-Za-z0-9])?$/;
const TLD = /^(?:[A-Za-z]{2,63}|xn--[A-Za-z0-9-]{1,59})$/;

export function isHostname(value: string): boolean {
  if (value.length < 1 || value.length > 253) return false;
  const labels = value.split('.');
  return labels.every((label) => LABEL.test(label));
}

/** True when `value` is exactly one plain `local@domain` mailbox. */
export function isPlainAddress(value: unknown): value is string {
  if (typeof value !== 'string' || value.length < 3 || value.length > MAX_ADDRESS_LENGTH) return false;
  const at = value.indexOf('@');
  if (at < 1 || at !== value.lastIndexOf('@')) return false;
  const local = value.slice(0, at);
  const domain = value.slice(at + 1);
  if (local.length > MAX_LOCAL_LENGTH || !LOCAL.test(local) || local.includes('..')) return false;
  if (value.includes('=?')) return false;
  const labels = domain.split('.');
  if (labels.length < 2 || !isHostname(domain)) return false;
  return TLD.test(labels[labels.length - 1] ?? '');
}

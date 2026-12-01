import { domainToASCII } from 'node:url';
import { type IpAddress, parseIp } from './ip.ts';

export type Host =
  | { readonly kind: 'ip'; readonly ip: IpAddress }
  // lower case ASCII (punycode) without a trailing dot; the original spelling stays in the URL
  | { readonly kind: 'name'; readonly name: string };

const LABEL = /^[a-z0-9_](?:[a-z0-9_-]{0,61}[a-z0-9_])?$/;

// The only way user text becomes a host. domainToASCII applies the WHATWG rules, so the decimal, octal, hex and
// short IPv4 forms and full-width digits become ordinary dotted addresses and meet the address policy.
export function parseHost(input: string): Host | null {
  if (typeof input !== 'string' || input.length === 0 || input.length > 1024) return null;
  const bracketed = /^\[(.*)\]$/.exec(input);
  if (bracketed !== null || input.includes(':')) {
    const ip = parseIp(bracketed === null ? input : (bracketed[1] ?? ''));
    return ip?.family === 6 ? { kind: 'ip', ip } : null;
  }
  if (/[\s\p{Cc}/\\@?#%[\]]/u.test(input)) return null;
  const ascii = domainToASCII(input);
  const ip = parseIp(ascii);
  if (ip !== null) return { kind: 'ip', ip };
  const name = ascii.endsWith('.') ? ascii.slice(0, -1) : ascii;
  if (name.length === 0 || name.length > 253) return null;
  const labels = name.split('.');
  if (!labels.every((label) => LABEL.test(label))) return null;
  // a numeric last label is an IPv4 spelling somebody else may understand differently
  if (/^(?:\d+|0x[0-9a-f]*)$/.test(labels.at(-1) ?? '')) return null;
  return { kind: 'name', name };
}

export const hostText = (host: Host): string => (host.kind === 'ip' ? host.ip.text : host.name);

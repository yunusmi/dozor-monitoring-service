import { hasRole } from '../../app/public';
import { hostPatternIsValid, keyIsValid, nameIsValid } from './contract';

/**
 * The rule for "the same name" (BUSINESS_LOGIC 6 only says "имя уникально"; the case and whitespace rules are an ASSUMPTION, kept in one place):
 * surrounding spaces are cut, runs of spaces collapse to one, letter case is ignored. "Staging", " staging " and "STAGING" are one name.
 * The server stays the judge: its `conflict` answer is shown too.
 */
export function normalizeName(raw: string): string {
  return raw.normalize('NFC').trim().replace(/\s+/gu, ' ').toLocaleLowerCase();
}

/** What is sent: trimmed, inner runs collapsed, case kept. */
export function cleanName(raw: string): string {
  return raw.normalize('NFC').trim().replace(/\s+/gu, ' ');
}

export interface Named {
  readonly id: string;
  readonly name: string;
  readonly key: string;
}

export type NameProblem = 'required' | 'invalid' | 'taken';
export type KeyProblem = 'required' | 'invalid' | 'taken';

export function nameProblem(raw: string, existing: readonly Named[], exceptId?: string): NameProblem | null {
  const name = cleanName(raw);
  if (name === '') return 'required';
  if (!nameIsValid(name)) return 'invalid';
  const wanted = normalizeName(name);
  return existing.some((e) => e.id !== exceptId && normalizeName(e.name) === wanted) ? 'taken' : null;
}

/** Keys are lower-case slugs already, so the comparison is exact. */
export function keyProblem(raw: string, existing: readonly Named[]): KeyProblem | null {
  const key = raw.trim();
  if (key === '') return 'required';
  if (!keyIsValid(key)) return 'invalid';
  return existing.some((e) => e.key === key) ? 'taken' : null;
}

/** A key suggestion from a (latin) name: "Staging EU" becomes "staging-eu". Names without latin letters give nothing. */
export function suggestKey(name: string): string {
  return cleanName(name).toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 40);
}

export interface Rights {
  /** Create, rename, delete and copy. */
  readonly canManage: boolean;
}

/**
 * BUSINESS_LOGIC 1 + Q-51 item 2: environments are edited only by an owner or an administrator WITHOUT an environment restriction.
 * Deny by default: an unknown or missing role, or a limited (or unknown) scope, gets nothing. The server checks again.
 */
export function rightsOf(member: { readonly role: string | null | undefined; readonly unrestrictedScope: boolean } | null | undefined): Rights {
  return { canManage: member != null && member.unrestrictedScope && hasRole(member.role, 'admin') };
}

export type RuleProblem = 'invalid' | 'braces' | 'needsService';

const SERVICE = '{service}';
const countService = (s: string): number => s.split(SERVICE).length - 1;

/**
 * One side of the address rule. The contract only checks characters (`[a-z0-9.{}-]`); the meaning is stricter (BUSINESS_LOGIC 2):
 * braces only as `{service}`, and exactly one of them. On the `to` side it is needed because without it every service maps to the same host.
 * (A `from` without {service} would match one literal host, never a family of services, so it is refused too.)
 */
export function rulePatternProblem(raw: string): RuleProblem | null {
  const v = raw.trim();
  if (!hostPatternIsValid(v)) return 'invalid';
  if (v.split(SERVICE).join('').match(/[{}]/) !== null) return 'braces';
  return countService(v) === 1 ? null : 'needsService';
}

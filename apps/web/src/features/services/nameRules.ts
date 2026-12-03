import { baseUrlIsValid } from './contract';
import { nameIsValid, ownerIsValid } from './contract';

export { baseUrlIsValid };

/** What is sent: trimmed, inner runs of spaces collapsed, case kept. */
export const cleanName = (raw: string): string => raw.normalize('NFC').trim().replace(/\s+/gu, ' ');

/**
 * The rule for "the same name" (BUSINESS_LOGIC only says services are unique by name; the case and whitespace rules are an ASSUMPTION
 * kept in one place, the same as for environments): surrounding spaces are cut, runs of spaces collapse, letter case is ignored.
 * The server stays the judge: its `conflict` answer is shown too.
 */
export const normalizeName = (raw: string): string => cleanName(raw).toLocaleLowerCase();

export type NameProblem = 'required' | 'invalid' | 'taken';

export function nameProblem(raw: string, existing: readonly { id: string; name: string }[], exceptId?: string): NameProblem | null {
  const name = cleanName(raw);
  if (name === '') return 'required';
  if (!nameIsValid(name)) return 'invalid';
  const wanted = normalizeName(name);
  return existing.some((e) => e.id !== exceptId && normalizeName(e.name) === wanted) ? 'taken' : null;
}

/** The owner team is optional: empty is "none". */
export const ownerProblem = (raw: string): 'invalid' | null => (cleanName(raw) === '' || ownerIsValid(cleanName(raw)) ? null : 'invalid');

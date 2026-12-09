import { useQuery } from '@tanstack/react-query';
import { useCallback, useMemo } from 'react';
import { queryKey } from '../../app/public';
import type { MemberRecord } from './contract';
import { messages } from './messages';
import type { IncidentsSource } from './source';
import { cleanForDisplay } from './text';
import { retryOnce, useIncidentScope } from './useIncidents';

/**
 * Who an id in an incident is (source.ts, items 3 and 15):
 *   me      - the signed-in member;
 *   named   - a member of the loaded list (the name, or the e-mail when the member has none);
 *   former  - an id the LOADED list does not hold: the person left or was removed;
 *   unknown - the list is loading or failed, so nobody can be called former.
 */
export type Person =
  | { readonly kind: 'me' }
  | { readonly kind: 'named'; readonly name: string }
  | { readonly kind: 'former' }
  | { readonly kind: 'unknown' };

/** Members by id (lower-cased: an id is a UUID, its case carries nothing). */
export type MemberIndex = ReadonlyMap<string, MemberRecord>;

export function indexMembers(members: readonly MemberRecord[]): MemberIndex {
  return new Map(members.map((m) => [m.user_id.toLowerCase(), m] as const));
}

export const NAME_MAX = 120;

/** `members` null: the list is not there (loading or failed). */
export function personOf(id: string, userId: string, members: MemberIndex | null): Person {
  const key = id.toLowerCase();
  if (userId !== '' && key === userId.toLowerCase()) return { kind: 'me' };
  if (members === null) return { kind: 'unknown' };
  const member = members.get(key);
  if (member === undefined) return { kind: 'former' };
  const name = cleanForDisplay(member.name ?? '', NAME_MAX).trim();
  const email = cleanForDisplay(member.email, NAME_MAX).trim();
  const shown = name !== '' ? name : email;
  // a member with neither (a broken row) is still a member: never "former", never an empty line
  return shown === '' ? { kind: 'unknown' } : { kind: 'named', name: shown };
}

/** The members list, once per company, kept 5 minutes. Its own resource, so an incident event does not re-read it. */
export function useMembers(source: IncidentsSource) {
  const scope = useIncidentScope();
  return useQuery({
    queryKey: queryKey({ orgId: scope.orgId, envId: null }, 'incident-members'),
    queryFn: ({ signal }) => source.members(scope.orgId, signal),
    enabled: scope.orgId !== '',
    staleTime: 5 * 60_000,
    retry: retryOnce,
  });
}

/** The words for a person, shared by the timeline, the owner line of A2 and the owner column of I1. */
export function usePeople(source: IncidentsSource, userId: string) {
  const t = messages.useT();
  const members = useMembers(source);
  const index = useMemo(() => (members.data === undefined ? null : indexMembers(members.data)), [members.data]);
  const who = useCallback((id: string): Person => personOf(id, userId, index), [userId, index]);
  return useMemo(() => ({
    who,
    /** Lower case, for the middle of a line: "вы", "Аня К.", "бывший участник"; null when nothing is known. */
    inline(person: Person): string | null {
      switch (person.kind) {
        case 'me': return t('personYou');
        case 'named': return person.name;
        case 'former': return t('personFormer');
        default: return null;
      }
    },
    /** The owner of an incident (I1 column, A2 line): "Вы", the name, "Бывший участник", "Участник", or "не назначен". */
    owner(ackedBy: string | null): string {
      if (ackedBy === null) return t('ownerNone');
      const person = who(ackedBy);
      switch (person.kind) {
        case 'me': return t('ownerMe');
        case 'named': return person.name;
        case 'former': return t('ownerFormer');
        default: return t('ownerMember');
      }
    },
  }), [t, who]);
}

export type People = ReturnType<typeof usePeople>;

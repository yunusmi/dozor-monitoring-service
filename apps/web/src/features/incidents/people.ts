import { useQuery } from '@tanstack/react-query';
import { useCallback, useMemo } from 'react';
import { queryKey } from '../../app/public';
import type { MemberRecord } from './contract';
import { messages } from './messages';
import type { IncidentsSource } from './source';
import { cleanForDisplay } from './text';
import { DENIED, orDenied, staleUnlessDenied, useLimitedScope, type Denied, type Loaded } from './useContextData';
import { retryOnce, useIncidentScope } from './useIncidents';

/**
 * Who an id in an incident is (source.ts, items 3 and 15):
 *   me       - the signed-in member;
 *   named    - a member of the loaded list (the name, or the e-mail when the member has none);
 *   unlisted - an id the loaded list does not hold. NOT "former": an API token acts under its own id, and the list stops at 1000
 *              members, so leaving can never be proved here;
 *   unknown  - the list is loading, failed or is not for this member, or the row names nobody.
 */
export type Person =
  | { readonly kind: 'me' }
  | { readonly kind: 'named'; readonly name: string }
  | { readonly kind: 'unlisted' }
  | { readonly kind: 'unknown' };

/** Members by id (lower-cased: an id is a UUID, its case carries nothing). */
export type MemberIndex = ReadonlyMap<string, MemberRecord>;

export function indexMembers(members: readonly MemberRecord[]): MemberIndex {
  return new Map(members.map((m) => [m.user_id.toLowerCase(), m] as const));
}

export const NAME_MAX = 120;

/** The same member id, in any case (an id is a UUID, its case carries nothing); an empty or missing id is nobody. */
export function sameId(a: string | null, b: string): boolean {
  return a !== null && a !== '' && b !== '' && a.toLowerCase() === b.toLowerCase();
}

/** `members` null: the list is not there (loading, failed, or not for this member). */
export function personOf(id: string, userId: string, members: MemberIndex | null): Person {
  if (sameId(id, userId)) return { kind: 'me' };
  if (members === null) return { kind: 'unknown' };
  const member = members.get(id.toLowerCase());
  if (member === undefined) return { kind: 'unlisted' };
  const name = cleanForDisplay(member.name ?? '', NAME_MAX).trim();
  const email = cleanForDisplay(member.email, NAME_MAX).trim();
  const shown = name !== '' ? name : email;
  // a member with neither (a broken row) is still a member: never an empty line
  return shown === '' ? { kind: 'unknown' } : { kind: 'named', name: shown };
}

/** How long the members list is kept. */
export const MEMBERS_STALE_MS = 5 * 60_000;

/**
 * The members list, once per company, kept 5 minutes. Its own resource, so an incident event does not re-read it. Company-wide `view`:
 * a limited member is not asked (DENIED at once), and a 403 is kept as DENIED, so it is not asked again on every screen.
 */
export function useMembers(source: IncidentsSource): Loaded<readonly MemberRecord[] | Denied> {
  const scope = useIncidentScope();
  const limited = useLimitedScope();
  const query = useQuery({
    queryKey: queryKey({ orgId: scope.orgId, envId: null }, 'incident-members'),
    queryFn: ({ signal }) => orDenied(() => source.members(scope.orgId, signal)),
    enabled: scope.orgId !== '' && !limited,
    staleTime: staleUnlessDenied(MEMBERS_STALE_MS),
    retry: retryOnce,
  });
  return { data: limited ? DENIED : query.data, isError: !limited && query.isError, refetch: query.refetch };
}

/** The words for a person, lower case for the middle of a line: "вы", "Аня К.", "участник или API-токен"; null when nothing is known. */
export function useInlinePerson() {
  const t = messages.useT();
  return useCallback((person: Person): string | null => {
    switch (person.kind) {
      case 'me': return t('personYou');
      case 'named': return person.name;
      case 'unlisted': return t('personUnlisted');
      default: return null;
    }
  }, [t]);
}

/** The words for a person, shared by the timeline, the owner line of A2 and the owner column of I1. */
export function usePeople(source: IncidentsSource, userId: string) {
  const t = messages.useT();
  const members = useMembers(source);
  const list = members.data;
  const index = useMemo(() => (list === undefined || list === DENIED ? null : indexMembers(list)), [list]);
  const who = useCallback((id: string): Person => personOf(id, userId, index), [userId, index]);
  return useMemo(() => ({
    who,
    /**
     * The owner of an incident (I1 column, A2 line): "Вы", the name, "Участник", or "не назначен". `acked_by` is a member (for an act by
     * an API token, the member who created it), so an id outside the list is still "a member".
     */
    owner(ackedBy: string | null): string {
      if (ackedBy === null) return t('ownerNone');
      const person = who(ackedBy);
      switch (person.kind) {
        case 'me': return t('ownerMe');
        case 'named': return person.name;
        default: return t('ownerMember');
      }
    },
  }), [t, who]);
}

export type People = ReturnType<typeof usePeople>;

import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { useEffect, useState } from 'react';
import { queryKey, useActionKey, useSession, type QueryScope } from '../../app/public';
import type { Actor } from './rules';
import type { TeamSource } from './source';

/** Who is acting, as the rules need it. An unknown role stays a string: `hasRole` denies it. */
export function useActor(): Actor {
  const { snapshot, company } = useSession();
  return { userId: snapshot.user.id, role: company?.role ?? '', unrestrictedScope: company?.unrestrictedScope === true };
}

export function useTeamScope(): QueryScope {
  const { company } = useSession();
  return { orgId: company?.id ?? '', envId: null };
}

/** `Date.now()` that moves on once a minute, so an invite turns "expired" without a reload. */
export function useNow(): number {
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    const timer = setInterval(() => { setNow(Date.now()); }, 60_000);
    return () => { clearInterval(timer); };
  }, []);
  return now;
}

export type TeamResource = 'members' | 'invites' | 'api-tokens';

export function useMembers(source: TeamSource, enabled = true) {
  const scope = useTeamScope();
  return useQuery({ queryKey: queryKey(scope, 'members'), queryFn: ({ signal }) => source.listMembers(signal), enabled });
}

/** `enabled`: the invites and the tokens are for administrators; nobody else asks (the server would answer 403). */
export function useInvites(source: TeamSource, enabled: boolean) {
  const scope = useTeamScope();
  return useQuery({ queryKey: queryKey(scope, 'invites'), queryFn: ({ signal }) => source.listInvites(signal), enabled });
}

export function useTokens(source: TeamSource, enabled: boolean) {
  const scope = useTeamScope();
  return useQuery({ queryKey: queryKey(scope, 'api-tokens'), queryFn: ({ signal }) => source.listTokens(signal), enabled });
}

/**
 * One user action: runs `run(key)` with the Idempotency-Key of the action, refreshes the lists it changed, reports the outcome.
 * Use it for everything EXCEPT creating a token: its answer carries the token value, which must never enter a cache (see TokenCreateDialog).
 */
export function useTeamAction<V>(run: (value: V, key: string) => Promise<unknown>, refresh: readonly TeamResource[]) {
  const client = useQueryClient();
  const scope = useTeamScope();
  const { key, settle } = useActionKey();
  const mutation = useMutation({
    mutationFn: async (value: V) => {
      try {
        await run(value, key());
        settle();
      } catch (error) {
        settle(error);
        throw error;
      }
    },
    onSettled: async () => {
      await Promise.all(refresh.map((resource) => client.invalidateQueries({ queryKey: queryKey(scope, resource) })));
    },
  });
  return { run: mutation.mutateAsync, pending: mutation.isPending, error: mutation.error, reset: mutation.reset };
}

import { useQuery, useQueryClient } from '@tanstack/react-query';
import { useCallback, useMemo } from 'react';
import { ApiError, isAbort, keyIsSettled, queryKey, useSession, useSessionActions } from '../../app/public';
import type { EnvironmentRow, EnvironmentsSource } from './source';

/** `['dozor', org, 'all', 'environments', ...]`: environments belong to the company, not to one environment. */
export function useEnvironmentsScope() {
  const { company } = useSession();
  const orgId = company?.id ?? '';
  return useMemo(() => ({ orgId, envId: null }), [orgId]);
}

export function useEnvironmentList(source: EnvironmentsSource) {
  const { company } = useSession();
  const scope = useEnvironmentsScope();
  const result = useQuery({
    queryKey: queryKey(scope, 'environments', 'list'),
    queryFn: ({ signal }) => source.list(signal),
    // an abort is not a failure; anything else is shown with a retry
    retry: (count, error) => !isAbort(error) && count < 1,
  });
  const limited = company?.unrestrictedScope !== true;
  const allowedIds = useMemo(() => new Set((company?.environments ?? []).map((e) => e.id)), [company?.environments]);
  // the server already applies env_scope (Q-51); a limited member also never sees a row outside the session's own list (fails closed)
  const rows = useMemo<readonly EnvironmentRow[]>(() => {
    const data = result.data ?? [];
    return limited ? data.filter((r) => allowedIds.has(r.id)) : data;
  }, [result.data, limited, allowedIds]);
  return { result, rows, all: result.data ?? [], limited };
}

/** The archived environments (Q-65), asked for only by those who may restore them. */
export function useArchivedList(source: EnvironmentsSource, enabled: boolean) {
  const scope = useEnvironmentsScope();
  return useQuery({
    queryKey: queryKey(scope, 'environments', 'archived'),
    queryFn: ({ signal }) => source.listArchived(signal),
    enabled,
    retry: (count, error) => !isAbort(error) && count < 1,
  });
}

/**
 * After every change of the environment set (create, copy, rename, archive, restore, and an unknown outcome of those): the lists of
 * this screen AND the session, so the switcher in the shell and `useSession()` show the same set. A failed session reload is the
 * session's own business (reported there); it never fails the write that already happened.
 */
export function useRefreshEnvironments(): () => Promise<void> {
  const client = useQueryClient();
  const scope = useEnvironmentsScope();
  const session = useSessionActions();
  return useCallback(async () => {
    await Promise.all([
      client.invalidateQueries({ queryKey: queryKey(scope, 'environments') }),
      session.refresh().catch(() => undefined),
    ]);
  }, [client, scope, session]);
}

export type ServerProblem =
  | { kind: 'conflict'; field: 'name' | 'key' }
  | { kind: 'forbidden' }
  /** The environment is not there (any more): for an archive that is the wanted end state, for a restore the 30 days are over. */
  | { kind: 'gone'; notFound: boolean }
  /** The outcome is not known (no answer, 5xx, 408, an unreadable 2xx): the change may already be saved. Never say "not accepted". */
  | { kind: 'unknown' }
  | { kind: 'other' };

const FORBIDDEN_CODES: readonly string[] = ['forbidden', 'env_scope_denied', 'insufficient_scope'];

/** What a failed write means for the form. The code decides, never the message text. */
export function readServerProblem(error: unknown): ServerProblem {
  // an answer that may not be final (5xx, 408, a lost reply, an unreadable 2xx) decides nothing, whatever code it carries
  if (!keyIsSettled(error)) return { kind: 'unknown' };
  if (error instanceof ApiError) {
    // the first try is still running or its answer is lost: the outcome is unknown, never "not accepted" (T-041 round 2)
    if (error.code === 'idempotency_in_progress') return { kind: 'unknown' };
    if (error.code === 'conflict') return { kind: 'conflict', field: error.field === 'key' ? 'key' : 'name' };
    if (error.status === 404 || error.code === 'not_found') return { kind: 'gone', notFound: error.code === 'not_found' };
    if (FORBIDDEN_CODES.includes(error.code) || error.status === 403) return { kind: 'forbidden' };
    if (error.mayHaveBeenApplied || error.status >= 500 || error.status === 408) return { kind: 'unknown' };
    return { kind: 'other' };
  }
  // a network error, a timeout, a thrown parse error: no definite answer from the server
  return { kind: 'unknown' };
}

type Translate = (key: 'saveFailedTitle' | 'saveFailedText' | 'forbiddenText' | 'maybeSavedTitle' | 'maybeSavedText' | 'goneTitle' | 'goneText') => string;

/** Whether the environment a write aims at is known to be gone (`not_found`): the list and the session are worth a reload. */
export const isVanished = (problem: ServerProblem): boolean => problem.kind === 'gone' && problem.notFound;

/** The banner for a problem that is not a field error: a refusal, no right, or an outcome nobody knows. */
export function failureText(problem: ServerProblem, t: Translate, goneWording = false): { title: string; text: string } {
  // only rename and copy name a vanished environment, and only for the code `not_found`: a bare 404 of a create is a plain refusal
  if (goneWording && problem.kind === 'gone' && problem.notFound) return { title: t('goneTitle'), text: t('goneText') };
  if (problem.kind === 'unknown') return { title: t('maybeSavedTitle'), text: t('maybeSavedText') };
  return { title: t('saveFailedTitle'), text: problem.kind === 'forbidden' ? t('forbiddenText') : t('saveFailedText') };
}

/** What a 409 `conflict` of the archive call blames. A missing or unreadable `field` blames both (the safe, complete reading). */
export function readInUse(error: unknown): { agents: boolean; scopes: boolean } | null {
  if (!(error instanceof ApiError) || error.status !== 409 || error.code !== 'conflict') return null;
  const parts = (error.field ?? '').split(',').map((p) => p.trim());
  const agents = parts.includes('agents');
  const scopes = parts.includes('scopes');
  return agents || scopes ? { agents, scopes } : { agents: true, scopes: true };
}

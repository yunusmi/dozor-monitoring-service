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
  /** `scopeDenied`: the code `env_scope_denied` (the member is limited to some environments, Q-51 (2)); otherwise a plain refusal. */
  | { kind: 'forbidden'; scopeDenied: boolean }
  /** The environment is not there (any more): for an archive that is the wanted end state, for a restore it is gone for good. */
  | { kind: 'gone'; notFound: boolean }
  /** 409 `invalid_state`: production is never archived; a restore more than 30 days after the archive, or of one not archived. */
  | { kind: 'state' }
  /** 409 `limit_reached`: the company already has the most environments a plan allows. */
  | { kind: 'limit' }
  /** The outcome is not known (no answer, 5xx, 408, an unreadable 2xx): the change may already be saved. Never say "not accepted". */
  | { kind: 'unknown' }
  | { kind: 'other' };

const FORBIDDEN_CODES: readonly string[] = ['forbidden', 'env_scope_denied', 'insufficient_scope'];

/** The server names a field by its dotted path (`body.key`); older answers and the fake use the bare name. */
const isKeyField = (field: string | undefined): boolean => field === 'key' || field === 'body.key';

/** What a failed write means for the form. The code decides, never the message text. */
export function readServerProblem(error: unknown): ServerProblem {
  // an answer that may not be final (5xx, 408, a lost reply, an unreadable 2xx) decides nothing, whatever code it carries
  if (!keyIsSettled(error)) return { kind: 'unknown' };
  if (error instanceof ApiError) {
    // the first try is still running or its answer is lost: the outcome is unknown, never "not accepted" (T-041 round 2)
    if (error.code === 'idempotency_in_progress') return { kind: 'unknown' };
    if (error.code === 'conflict') return { kind: 'conflict', field: isKeyField(error.field) ? 'key' : 'name' };
    if (error.status === 404 || error.code === 'not_found') return { kind: 'gone', notFound: error.code === 'not_found' };
    if (FORBIDDEN_CODES.includes(error.code) || error.status === 403) return { kind: 'forbidden', scopeDenied: error.code === 'env_scope_denied' };
    if (error.mayHaveBeenApplied || error.status >= 500 || error.status === 408) return { kind: 'unknown' };
    if (error.code === 'invalid_state') return { kind: 'state' };
    if (error.code === 'limit_reached') return { kind: 'limit' };
    return { kind: 'other' };
  }
  // a network error, a timeout, a thrown parse error: no definite answer from the server
  return { kind: 'unknown' };
}

type Translate = (
  key: 'saveFailedTitle' | 'saveFailedText' | 'forbiddenText' | 'scopeDeniedText' | 'limitText' | 'maybeSavedTitle' | 'maybeSavedText' | 'goneTitle' | 'goneText',
) => string;

/** The text of a refusal by rights: `env_scope_denied` says why (a limited member), anything else is the plain "no right". */
export const forbiddenText = (problem: { scopeDenied: boolean }, t: Translate): string => (problem.scopeDenied ? t('scopeDeniedText') : t('forbiddenText'));

/** Whether the environment a write aims at is known to be gone (`not_found`): the list and the session are worth a reload. */
export const isVanished = (problem: ServerProblem): boolean => problem.kind === 'gone' && problem.notFound;

/** The banner for a problem that is not a field error: a refusal, no right, or an outcome nobody knows. */
export function failureText(problem: ServerProblem, t: Translate, goneWording = false): { title: string; text: string } {
  // only rename and copy name a vanished environment, and only for the code `not_found`: a bare 404 of a create is a plain refusal
  if (goneWording && problem.kind === 'gone' && problem.notFound) return { title: t('goneTitle'), text: t('goneText') };
  if (problem.kind === 'unknown') return { title: t('maybeSavedTitle'), text: t('maybeSavedText') };
  if (problem.kind === 'forbidden') return { title: t('saveFailedTitle'), text: forbiddenText(problem, t) };
  if (problem.kind === 'limit') return { title: t('saveFailedTitle'), text: t('limitText') };
  return { title: t('saveFailedTitle'), text: t('saveFailedText') };
}

/** At most this many reasons are read from a `field` list: the server sends one or two, a longer value is not split without end. */
const MAX_FIELD_PARTS = 8;

/**
 * What a 409 `conflict` of the archive call blames. The API (environments.controller) sends `field` = `agents` (an agent works only
 * here) or `env_scope` (a member, invite or API token is limited to this environment only); `scopes` and a comma list are read too.
 * A missing or unreadable `field` blames both (the safe, complete reading).
 */
export function readInUse(error: unknown): { agents: boolean; scopes: boolean } | null {
  if (!(error instanceof ApiError) || error.status !== 409 || error.code !== 'conflict') return null;
  const parts = (error.field ?? '').split(',', MAX_FIELD_PARTS).map((p) => p.trim());
  const agents = parts.includes('agents');
  const scopes = parts.includes('env_scope') || parts.includes('scopes');
  return agents || scopes ? { agents, scopes } : { agents: true, scopes: true };
}

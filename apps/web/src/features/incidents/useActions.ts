import { useQueryClient } from '@tanstack/react-query';
import { useCallback, useEffect, useRef, useState } from 'react';
import { queryKey, useActionKey } from '../../app/public';
import type { IncidentDetailRecord } from './contract';
import type { IncidentsSource } from './source';
import { readServerProblem, useIncidentScope, type ServerProblem } from './useIncidents';

export type ActionKind = 'ack' | 'escalate' | 'resolve';
export type Outcome = { readonly ok: true } | { readonly ok: false; readonly problem: ServerProblem };

export function useMounted(): { readonly current: boolean } {
  const ref = useRef(true);
  useEffect(() => {
    ref.current = true;
    return () => { ref.current = false; };
  }, []);
  return ref;
}

/**
 * Ack, escalate and resolve of ONE incident. Each has its own Idempotency-Key, kept while the outcome is unknown (a retry of the same
 * action reuses it) and renewed after an answer. A second press while one runs does nothing. Whatever the outcome, anything but a
 * clean success or a plain refusal re-reads the incident: the screen must not keep guessing.
 */
export function useIncidentActions(source: IncidentsSource, id: string) {
  const client = useQueryClient();
  const scope = useIncidentScope();
  const mounted = useMounted();
  const ack = useActionKey();
  const escalate = useActionKey();
  const resolve = useActionKey();
  const [busy, setBusy] = useState<ActionKind | null>(null);
  const running = useRef(false);

  const refresh = useCallback(() => client.invalidateQueries({ queryKey: queryKey(scope, 'incidents') }), [client, scope]);

  const run = useCallback(
    async (kind: ActionKind, expectLevel?: number): Promise<Outcome | null> => {
      if (running.current) return null;
      running.current = true;
      setBusy(kind);
      const holder = kind === 'ack' ? ack : kind === 'escalate' ? escalate : resolve;
      try {
        const incident = await (kind === 'ack' ? source.ack(id, holder.key()) : kind === 'escalate' ? source.escalate(id, holder.key(), expectLevel) : source.resolve(id, holder.key()));
        holder.settle();
        // the answer is the incident as it is now: show it at once, then read the events (they changed too)
        // The AI state is answered by the detail only (source.ts item 4): the summary shown stays until the refresh below brings it.
        client.setQueryData<IncidentDetailRecord>(queryKey(scope, 'incidents', 'one', id), (old) => (old === undefined ? old : { ...old, ...incident, ai_summary: old.ai_summary }));
        void refresh();
        return { ok: true };
      } catch (error) {
        holder.settle(error);
        const problem = readServerProblem(error);
        if (problem.kind !== 'forbidden' && problem.kind !== 'other') void refresh();
        return { ok: false, problem };
      } finally {
        running.current = false;
        if (mounted.current) setBusy(null);
      }
    },
    [ack, escalate, resolve, client, scope, id, source, refresh, mounted],
  );

  return { run, busy, refresh };
}

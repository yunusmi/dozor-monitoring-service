import { useQuery, useQueryClient } from '@tanstack/react-query';
import { queryKey, useCompanyScope } from '../../app/public';
import type { AgentsSource } from './source';

/** `enabled`: nothing is requested for somebody who may not see agents (the server would answer 403). */
export function useAgents(source: AgentsSource, enabled: boolean) {
  const scope = useCompanyScope();
  return useQuery({ queryKey: queryKey(scope, 'agents'), queryFn: ({ signal }) => source.listAgents(signal), enabled });
}

export function useNotRunning(source: AgentsSource, enabled: boolean) {
  const scope = useCompanyScope();
  return useQuery({ queryKey: queryKey(scope, 'checks', 'not-running'), queryFn: ({ signal }) => source.listNotRunning(signal), enabled });
}

export function useEnvironmentChoices(source: AgentsSource) {
  const scope = useCompanyScope();
  return useQuery({ queryKey: queryKey(scope, 'environments', 'choices'), queryFn: ({ signal }) => source.listEnvironments(signal) });
}

/** The agent list and the checks left without an agent change together (Q-62). */
export function useRefreshAgents(): () => Promise<void> {
  const client = useQueryClient();
  const scope = useCompanyScope();
  return async () => {
    await Promise.all((['agents', 'checks'] as const).map((r) => client.invalidateQueries({ queryKey: queryKey(scope, r) })));
  };
}

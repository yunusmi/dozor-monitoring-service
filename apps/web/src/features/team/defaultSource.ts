import type { useApi } from '../../app/public';
import { createFakeTeamSource } from './fake';
import { createHttpTeamSource, type TeamSource } from './source';

let demo: TeamSource | null = null;

/**
 * The source of a page: the HTTP one, except in the demo mode (`vite --mode demo`, development only) where the backend does not
 * exist yet and one in-memory company is shared by both screens, so that a role change on one is seen on the other.
 */
export function createDefaultSource(api: ReturnType<typeof useApi>, orgId: string): TeamSource {
  if (import.meta.env.DEV && import.meta.env.MODE === 'demo') {
    demo ??= createFakeTeamSource();
    return demo;
  }
  return createHttpTeamSource(api, orgId);
}

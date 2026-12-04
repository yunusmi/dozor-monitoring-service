import { can } from '@dozor/core/config';
import { subjectOf, type Actor } from '../../app/public';

/**
 * Confirming or changing a dependency is `services.manage` (engineer, reach `environments`): a limited member must cover the environment
 * of the graph. The server decides again, with the environments of both services. Deny by default.
 */
export function canEditDependencies(actor: Actor, envId: string): boolean {
  return envId !== '' && can(subjectOf(actor), 'services.manage', { envIds: [envId] });
}

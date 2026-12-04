// The place rule the engine opens incidents by, and how an incident meets the access rules of core/config (T-017, Q-51). The
// worker checks no person's rights; the API does, with the incident object below (its form is pinned in pure.test.ts):
//  - A stored incident is passed as itself, before AND after a change (`before: 'new'` is only for an incident being created: a stored
//    one passed as new would make its environments "known" and skip the company check).
//  - An incident of a service carries the environments of that service (`serviceEnvIds`), never `service: 'none'`: that form is only
//    for an incident about something else than a service (an agent). With 'none' canChange would see no service and no ids to check.
//  - T1: an incident is opened only in an environment of its service. A limited member who may change the environment then may change
//    the incident; an incident outside its service could never be changed by a limited member.

export type PlaceRefusal = 'env_not_in_service' | 'env_archived' | 'env_missing';

/** Whether the engine may open an incident of a check of `serviceId` in this environment; null: it may. */
export function openingRefusal(env: { readonly exists: boolean; readonly archived: boolean; readonly inService: boolean }): PlaceRefusal | null {
  if (!env.exists) return 'env_missing';
  if (env.archived) return 'env_archived';
  return env.inService ? null : 'env_not_in_service';
}

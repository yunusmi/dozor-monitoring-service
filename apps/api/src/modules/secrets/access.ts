// What a member limited to some environments may see and change of a secret (T-033 brief): only the secrets that have a value in one
// of their environments, only those values, and only the checks they can see. The default value (`env_id` null) serves every
// environment, so it belongs to the company: a limited member neither sees it listed nor writes it, and changes the whole secret
// (name, type, deletion) only when every value of it lies in their environments.
//
// TODAY THIS IS DEFENCE IN DEPTH: `secrets.manage` is a company-wide action of core/config, so the central check of the foundation
// refuses a limited member before a handler runs. It becomes reachable when T-147 (object-scoped routes) or a change of the matrix
// lets such a member through; the handlers already ask these functions.
import { objectView } from '@dozor/core/config';

/** null: every environment. */
export type EnvScope = readonly string[] | null;

/** A check that references a secret, with what objectView needs to tell whether the reader sees it. */
export interface CheckUse {
  readonly checkId: string;
  /** Own environments of the check; null: those of its service. */
  readonly envIds: readonly string[] | null;
  /** Environments of its service (all rows of service_envs). */
  readonly serviceEnvIds: readonly string[];
}

/** The member as the handlers see it. */
export interface Reader {
  readonly role: string;
  readonly envScope: EnvScope;
}

const inside = (scope: readonly string[], envId: string | null): boolean => envId !== null && scope.includes(envId);

/** Whether the reader sees the secret at all. */
export function seesSecret(scope: EnvScope, valueEnvIds: readonly (string | null)[]): boolean {
  return scope === null || valueEnvIds.some((envId) => inside(scope, envId));
}

/** The environments with a value that the reader is shown (`null` = the default value, only for an unlimited reader). */
export function shownValueEnvIds(scope: EnvScope, valueEnvIds: readonly (string | null)[]): (string | null)[] {
  return scope === null ? [...valueEnvIds] : valueEnvIds.filter((envId) => inside(scope, envId));
}

/** Whether the reader may write values of these environments. */
export function mayWriteValues(scope: EnvScope, envIds: readonly (string | null)[]): boolean {
  return scope === null || envIds.every((envId) => inside(scope, envId));
}

/** Whether the reader may rename, retype or delete the secret: every stored value in their environments, no default value. */
export function mayChangeWhole(scope: EnvScope, valueEnvIds: readonly (string | null)[]): boolean {
  return scope === null || (valueEnvIds.length > 0 && valueEnvIds.every((envId) => inside(scope, envId)));
}

/** The checks of `uses` the reader sees (objectView of core/config); everything for an unlimited reader. */
export function visibleCheckIds(reader: Reader, uses: readonly CheckUse[], companyEnvIds: readonly string[]): string[] {
  if (reader.envScope === null) return uses.map((use) => use.checkId);
  return uses
    .filter((use) => objectView(reader, { kind: 'check', envIds: use.envIds, serviceEnvIds: use.serviceEnvIds }, companyEnvIds).visible)
    .map((use) => use.checkId);
}

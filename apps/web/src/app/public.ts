// What a feature (src/features/<id>/) may import from the app foundation. Anything else in src/app is internal.
//
//   import { defineFeature, defineMessages, queryKey, useApi, useSession, useFormat, IncidentActions } from '../../app/public';
//
// Adding a feature = adding a directory with `feature.ts` (see features/contract.ts); nothing else is edited.
import type { Subject } from '@dozor/core/config';
import type { QueryScope } from './api/keys';
import { useSession } from './services';
export { defineFeature } from './features/contract';
export type { PaletteSearchItem, PaletteSearchProps, PaletteSearchReport, FeatureModule, FeatureRoute, NavEntry, CappedCount, FeatureCommand, RouteAccess } from './features/contract';
export { defineMessages } from './i18n/messages';
export { useFormat, useI18n } from './i18n/context';
export { queryKey } from './api/keys';
export type { QueryScope } from './api/keys';
export { AbortedError, ApiError, isApiError, isAbort, isRetryable } from './api/errors';
export type { RequestOptions } from './api/client';
export { keyIsSettled, useActionKey } from './api/action-key';
export { routeCoversEndpoint } from './api/roles';
// Contract schemas and rules come only through app/api/contracts.ts (see contracts-boundary.test.ts).
export { storageRegions, toClient, Secret, SecretName, SecretValue, hasControl, parseLoginSecret } from './api/contracts';
export { useApi, useSession, useSessionState } from './services';
export { useSessionActions } from './session/actions';
export type { SessionActions } from './session/actions';
export { hasRole } from './session/types';
export type { Role } from './session/types';
export { IncidentActions } from './shell/BottomSlot';
export { useLayout } from './shell/layout';
export type { Layout } from './shell/layout';
export { useOpenPalette } from './shell/Shell';
// The one sink of the errors the UI survives (T-563).
export { reportError } from './report';
// M13 desktop notifications: one rule and one stored choice for the profile switch and the shell's incident alerts.
export { createBrowserDesktopApi, DEFAULT_PREFS, parseShift, readPrefs, shouldNotify, SNOOZE_CHOICES_MIN, writePrefs } from './shell/desktop';
export type { AlertSeverity, DesktopApi, DesktopDecisionInput, DesktopPermission, DesktopPrefs, DesktopShowOptions, ShiftState } from './shell/desktop';
export { safeNextPath } from './router/guards';
// Unsaved-changes guard for editors: one copy for every feature with a save bar.
export { useLeaveGuard } from './public/leave-guard';
// Loading and error of a list with a retry, and the outcome of an action: one copy for the features that list and act (T-167).
export { ActionError, QueryState, listQueryTexts, mayHaveBeenApplied } from './public/query-state';
export type { ActionTexts, QueryTexts } from './public/query-state';
export { useTheme } from './theme/ThemeProvider';
// The states of X7/X8 for any screen: an empty list, the offline banner, notices about agents, channels, secrets and updates.
// (features/states imports the app foundation by internal paths, so this re-export makes no import cycle.)
export { ListEmpty } from '../features/states/ListEmpty';
export type { EmptyKind } from '../features/states/ListEmpty';
export { OfflineBanner, NoticeBanner } from '../features/states/Banners';
export type { OfflineBannerProps, NoticeBannerProps } from '../features/states/Banners';
export { useOnline } from '../features/states/useOnline';
export { ErrorScreen } from '../features/states/ErrorScreen';
export type { ErrorKind } from '../features/states/ErrorScreen';

// Who is acting and the company-level query scope, one copy for the features that decide by role (agents, heartbeat, graph).
export interface Actor {
  readonly role: string;
  /** false: the member sees only some environments. */
  readonly unrestrictedScope: boolean;
  /** The environments the member sees (the server applies env_scope to this list); only used when the scope is limited. */
  readonly environmentIds: readonly string[];
  /** Every environment of the company the actor knows about (for a limited member the same list: what they see). */
  readonly companyEnvironmentIds: readonly string[];
}
/** An unrestricted member is `null` (every environment); a limited one is the list of what they see, never "all". */
export function subjectOf(actor: Actor): Subject {
  return { role: actor.role, envScope: actor.unrestrictedScope ? null : actor.environmentIds };
}
export function useActor(): Actor {
  const { company } = useSession();
  const ids = (company?.environments ?? []).map((e) => e.id);
  return { role: company?.role ?? '', unrestrictedScope: company?.unrestrictedScope === true, environmentIds: ids, companyEnvironmentIds: ids };
}
export function useCompanyScope(): QueryScope {
  const { company } = useSession();
  return { orgId: company?.id ?? '', envId: null };
}

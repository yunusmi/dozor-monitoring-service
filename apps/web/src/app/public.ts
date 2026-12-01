// What a feature (src/features/<id>/) may import from the app foundation. Anything else in src/app is internal.
//
//   import { defineFeature, defineMessages, queryKey, useApi, useSession, useFormat, IncidentActions } from '../../app/public';
//
// Adding a feature = adding a directory with `feature.ts` (see features/contract.ts); nothing else is edited.
export { defineFeature } from './features/contract';
export type { FeatureModule, FeatureRoute, NavEntry, FeatureCommand, RouteAccess } from './features/contract';
export { defineMessages } from './i18n/messages';
export { useFormat, useI18n } from './i18n/context';
export { queryKey } from './api/keys';
export type { QueryScope } from './api/keys';
export { ApiError, isApiError, isAbort } from './api/errors';
export type { RequestOptions } from './api/client';
export { useActionKey } from './api/action-key';
export { routeCoversEndpoint } from './api/roles';
export { useApi, useSession, useSessionState } from './services';
export { useSessionActions } from './session/actions';
export type { SessionActions } from './session/actions';
export { hasRole } from './session/types';
export type { Role } from './session/types';
export { IncidentActions } from './shell/BottomSlot';
export { useLayout } from './shell/layout';
export type { Layout } from './shell/layout';
export { useOpenPalette } from './shell/Shell';
export { safeNextPath } from './router/guards';
export { useTheme } from './theme/ThemeProvider';

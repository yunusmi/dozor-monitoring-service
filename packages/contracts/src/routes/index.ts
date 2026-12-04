import { z } from 'zod';
import { NONE, NotificationEvent, USER, Uuid, defineEndpoint, obj, type Mode } from '../common/index.ts';

export const MAX_ROUTES = 2000;
/** The matrix event x channel: a pair present = the event goes to the channel (DATA_MODEL routes). */
export const Route = (m: Mode) => obj(m, { event: NotificationEvent, channel_id: Uuid });
export const Routes = (m: Mode) => obj(m, { routes: z.array(Route(m)).max(MAX_ROUTES) });
export const RoutesRequest = Routes('req');
export const RoutesResponse = Routes('res');

/** Routing matrix */
export const routesGet = defineEndpoint({ ...NONE, id: 'routes.get', action: 'view', method: 'GET', path: '/api/v1/routes', auth: USER, response: RoutesResponse, summary: 'Routing matrix' });

/** Replace the routing matrix */
// minRole 'admin' of this endpoint is provisional: a product question for the owner (Q-54), not decided here.
export const routesPut = defineEndpoint({ ...NONE, id: 'routes.put', action: 'integrations.manage', minRole: 'admin', method: 'PUT', path: '/api/v1/routes', auth: USER, body: RoutesRequest, response: RoutesResponse, summary: 'Replace the routing matrix' });

export const endpoints = [routesGet, routesPut] as const;

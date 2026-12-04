import { defineFeature } from '../../app/public';
import { messages } from './messages';

/**
 * X5 heartbeat of a service. A tab of the service screen in the mockups; until that screen links here it is its own route.
 * Seeing is for any member, changing the schedule is gated again inside the screen (checks.manage, environments).
 */
export default defineFeature({
  id: 'heartbeat',
  i18n: [messages],
  routes: [
    { id: 'heartbeat.service', path: '/services/$serviceId/heartbeat', access: { kind: 'role', minRole: 'viewer' }, title: messages.ref('title'), component: () => import('./HeartbeatPage') },
  ],
});

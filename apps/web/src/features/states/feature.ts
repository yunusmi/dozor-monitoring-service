import { defineFeature } from '../../app/features/contract';
import { messages } from './messages';

export default defineFeature({
  id: 'states',
  i18n: [messages],
  routes: [
    { id: 'states.offline', path: '/offline', access: { kind: 'public' }, title: messages.ref('tabOffline'), component: () => import('./pages').then((m) => ({ default: m.OfflinePage })) },
    { id: 'states.maintenance', path: '/down-for-maintenance', access: { kind: 'public' }, title: messages.ref('tabMaintenance'), component: () => import('./pages').then((m) => ({ default: m.MaintenancePage })) },
    { id: 'states.server-error', path: '/server-error', access: { kind: 'public' }, title: messages.ref('tabUnavailable'), component: () => import('./pages').then((m) => ({ default: m.ServerErrorPage })) },
  ],
});

import { ChartBar } from '@phosphor-icons/react/dist/ssr/ChartBar';
import { defineFeature } from '../../app/public';
import { messages } from './messages';

export default defineFeature({
  id: 'analytics',
  i18n: [messages],
  routes: [
    // incident analytics are read-only: every member may open them; the server filters by role and environment scope.
    { id: 'analytics.page', path: '/analytics', access: { kind: 'role', minRole: 'viewer' }, title: messages.ref('title'), component: () => import('./AnalyticsPage') },
  ],
  navigation: [{ id: 'analytics.nav', section: 'product', label: messages.ref('navLabel'), icon: ChartBar, to: '/analytics', order: 45 }],
});

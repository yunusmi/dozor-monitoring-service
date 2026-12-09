import { defineFeature } from '../../app/public';
import { messages } from './messages';

export default defineFeature({
  id: 'analytics',
  i18n: [messages],
  routes: [
    // incident analytics are read-only: every member may open them; the server filters by role and environment scope.
    { id: 'analytics.page', path: '/analytics', access: { kind: 'role', minRole: 'viewer' }, title: messages.ref('title'), component: () => import('./AnalyticsPage') },
  ],
  // Not in the menu: I2 belongs to the "Инциденты" section of the mockups (the incident list links here). Kept in the Ctrl+K palette.
  commands: [{ id: 'analytics.open', label: messages.ref('navLabel'), action: { kind: 'navigate', to: '/analytics' } }],
});

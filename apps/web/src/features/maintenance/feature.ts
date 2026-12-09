import { defineFeature } from '../../app/public';
import { messages } from './messages';

export default defineFeature({
  id: 'maintenance',
  i18n: [messages],
  routes: [
    // rbac `maintenance.view`: every member; planning (`maintenance.manage`: engineer, whole company) is gated inside the screen, and the server decides again.
    { id: 'maintenance.page', path: '/maintenance', access: { kind: 'role', minRole: 'viewer' }, title: messages.ref('title'), component: () => import('./MaintenancePage') },
  ],
  // Not in the menu: the handoff menu (README "Оболочки экранов") has no entry for it (T-344). Kept in the Ctrl+K palette.
  commands: [{ id: 'maintenance.open', label: messages.ref('navLabel'), action: { kind: 'navigate', to: '/maintenance' } }],
});

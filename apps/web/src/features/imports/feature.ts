import { defineFeature } from '../../app/public';
import { messages } from './messages';

export default defineFeature({
  id: 'imports',
  i18n: [messages],
  routes: [
    // rbac `imports.manage`: owner and admin, reach company (a member limited to some environments may not import). Deny by default.
    { id: 'imports.page', path: '/settings/imports', access: { kind: 'role', minRole: 'admin', unrestrictedScope: true }, title: messages.ref('title'), component: () => import('./ImportsPage') },
  ],
  // Not in the menu: the handoff menu (README "Оболочки экранов") has no entry for it (T-344). Kept in the Ctrl+K palette.
  commands: [{ id: 'imports.open', label: messages.ref('navLabel'), action: { kind: 'navigate', to: '/settings/imports' } }],
});

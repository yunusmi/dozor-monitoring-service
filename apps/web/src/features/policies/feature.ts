import { defineFeature } from '../../app/public';
import { messages } from './messages';

export default defineFeature({
  id: 'policies',
  i18n: [messages],
  routes: [
    // Q-51 item 3 / rbac policies.view (reach "shown"): any member may view, also with a limited scope; the editor itself checks policies.manage (engineer, no scope limit). Deny by default.
    { id: 'policies.page', path: '/settings/escalation', access: { kind: 'role', minRole: 'viewer' }, title: messages.ref('title'), component: () => import('./PoliciesPage') },
  ],
  // Not in the settings menu: R2 belongs to the "Дежурства" section of the mockups (T-344). Kept in the Ctrl+K palette.
  commands: [{ id: 'policies.open', label: messages.ref('navLabel'), action: { kind: 'navigate', to: '/settings/escalation' } }],
});

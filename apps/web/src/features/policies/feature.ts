import { Siren } from '@phosphor-icons/react/dist/ssr/Siren';
import { defineFeature } from '../../app/public';
import { messages } from './messages';

export default defineFeature({
  id: 'policies',
  i18n: [messages],
  routes: [
    // Q-51 item 3 / rbac policies.view (reach "shown"): any member may view, also with a limited scope; the editor itself checks policies.manage (engineer, no scope limit). Deny by default.
    { id: 'policies.page', path: '/settings/escalation', access: { kind: 'role', minRole: 'viewer' }, title: messages.ref('title'), component: () => import('./PoliciesPage') },
  ],
  navigation: [{ id: 'policies.nav', section: 'settings', label: messages.ref('navLabel'), icon: Siren, to: '/settings/escalation', order: 50 }],
});

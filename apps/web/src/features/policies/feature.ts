import { Siren } from '@phosphor-icons/react/dist/ssr/Siren';
import { defineFeature } from '../../app/public';
import { messages } from './messages';

export default defineFeature({
  id: 'policies',
  i18n: [messages],
  routes: [
    // contracts: policies.list is for every role, create/update for engineer; Q-39/Q-51: not for a member limited to some environments. Deny by default.
    { id: 'policies.page', path: '/settings/escalation', access: { kind: 'role', minRole: 'viewer', unrestrictedScope: true }, title: messages.ref('title'), component: () => import('./PoliciesPage') },
  ],
  navigation: [{ id: 'policies.nav', section: 'settings', label: messages.ref('navLabel'), icon: Siren, to: '/settings/escalation', order: 50 }],
});

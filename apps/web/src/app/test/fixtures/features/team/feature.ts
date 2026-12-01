import { Users } from '@phosphor-icons/react/dist/ssr/Users';
import { defineFeature } from '../../../../features/contract';
import { defineMessages } from '../../../../i18n/messages';

export const messages = defineMessages('team', {
  ru: { title: 'Участники и роли' },
  en: { title: 'Members and roles' },
});

export default defineFeature({
  id: 'team',
  i18n: [messages],
  routes: [{ id: 'team.members', path: '/settings/members', access: { kind: 'role', minRole: 'admin' }, title: messages.ref('title'), component: () => import('./TeamPage') }],
  navigation: [{ id: 'team.nav', section: 'settings', label: messages.ref('title'), icon: Users, to: '/settings/members', order: 40 }],
});

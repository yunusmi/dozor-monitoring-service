import { Stack } from '@phosphor-icons/react/dist/ssr/Stack';
import { defineFeature } from '../../app/public';
import { messages } from './messages';

export default defineFeature({
  id: 'environments',
  i18n: [messages],
  routes: [
    // any member may open the list (a limited member sees only their environments); changing is gated inside the screen: owner or
    // admin without an environment restriction (BUSINESS_LOGIC 1, Q-51). The server decides again.
    { id: 'environments.list', path: '/settings/environments', access: { kind: 'role', minRole: 'viewer' }, title: messages.ref('title'), component: () => import('./EnvironmentsPage') },
  ],
  navigation: [
    // S1 is an entry of the app menu (README: ... Статус-страницы, Окружения, Агенты, Настройки), not of the settings menu.
    { id: 'environments.nav', section: 'product', label: messages.ref('navLabel'), icon: Stack, to: '/settings/environments', order: 55 },
  ],
});

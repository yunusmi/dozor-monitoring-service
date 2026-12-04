import { UserCircle } from '@phosphor-icons/react/dist/ssr/UserCircle';
import { defineFeature } from '../../app/public';
import { messages } from './messages';

export default defineFeature({
  id: 'profile',
  i18n: [messages],
  routes: [
    // X1: any signed-in person, about themselves only (a person without a company has a profile too). The server decides again.
    { id: 'profile.page', path: '/profile', access: { kind: 'signed-in' }, title: messages.ref('title'), component: () => import('./ProfilePage') },
  ],
  navigation: [{ id: 'profile.nav', section: 'settings', label: messages.ref('navLabel'), icon: UserCircle, to: '/profile', order: 5 }],
});

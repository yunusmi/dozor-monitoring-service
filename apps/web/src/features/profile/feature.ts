import { defineFeature } from '../../app/public';
import { messages } from './messages';

export default defineFeature({
  id: 'profile',
  i18n: [messages],
  routes: [
    // X1: any signed-in person, about themselves only (a person without a company has a profile too). The server decides again.
    { id: 'profile.page', path: '/profile', access: { kind: 'signed-in' }, title: messages.ref('title'), component: () => import('./ProfilePage') },
  ],
  // Not a menu entry: X1 is "Мой профиль" at the bottom of the sidebar and in the avatar menu (the shell links it). Kept in the Ctrl+K palette.
  commands: [{ id: 'profile.open', label: messages.ref('navLabel'), action: { kind: 'navigate', to: '/profile' } }],
});

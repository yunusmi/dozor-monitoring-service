import { defineFeature } from '../../../../features/contract';
import { defineMessages } from '../../../../i18n/messages';

export const messages = defineMessages('login', {
  ru: { title: 'Вход' },
  en: { title: 'Sign in' },
});

export default defineFeature({
  id: 'login',
  i18n: [messages],
  routes: [{ id: 'login.page', path: '/login', access: { kind: 'public' }, title: messages.ref('title'), component: () => import('./LoginPage') }],
});

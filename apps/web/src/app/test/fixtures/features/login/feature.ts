import { defineFeature } from '../../../../features/contract';
import { defineMessages } from '../../../../i18n/messages';

export const messages = defineMessages('login', {
  ru: { title: 'Вход', signIn: 'Войти', welcome: 'Добро пожаловать' },
  en: { title: 'Sign in', signIn: 'Log in', welcome: 'Welcome' },
});

export default defineFeature({
  id: 'login',
  i18n: [messages],
  routes: [
    { id: 'login.page', path: '/login', access: { kind: 'public' }, title: messages.ref('title'), component: () => import('./LoginPage') },
    // onboarding: needs a session but no company, and has no shell
    { id: 'login.welcome', path: '/welcome', access: { kind: 'signed-in' }, layout: 'bare', title: messages.ref('welcome'), component: () => import('./WelcomePage') },
  ],
});

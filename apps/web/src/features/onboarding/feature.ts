import { defineFeature } from '../../app/public';
import { messages } from './messages';

export default defineFeature({
  id: 'onboarding',
  i18n: [messages],
  routes: [
    // O2-O4: a signed-in user, also one without a company yet (that is who needs it). No sidebar: the shell shows the company's sections.
    { id: 'onboarding.wizard', path: '/onboarding', access: { kind: 'signed-in' }, layout: 'bare', title: messages.ref('title'), component: () => import('./OnboardingPage') },
  ],
});

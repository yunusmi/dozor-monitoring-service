import { LockKey } from '@phosphor-icons/react/dist/ssr/LockKey';
import { defineFeature } from '../../app/public';
import { messages } from './messages';

export default defineFeature({
  id: 'secrets',
  i18n: [messages],
  routes: [
    // BUSINESS_LOGIC 1: secrets are for owner and admin; Q-51: not for a member limited to some environments. Deny by default.
    { id: 'secrets.page', path: '/settings/secrets', access: { kind: 'role', minRole: 'admin', unrestrictedScope: true }, title: messages.ref('title'), component: () => import('./SecretsPage') },
  ],
  navigation: [{ id: 'secrets.nav', section: 'settings', label: messages.ref('navLabel'), icon: LockKey, to: '/settings/secrets', order: 60 }],
});

import { Users } from '@phosphor-icons/react/dist/ssr/Users';
import { Plugs } from '@phosphor-icons/react/dist/ssr/Plugs';
import { defineFeature } from '../../../../features/contract';
import { defineMessages } from '../../../../i18n/messages';

export const messages = defineMessages('team', {
  ru: { title: 'Участники и роли', envs: 'Окружения', wipe: 'Очистить окружение' },
  en: { title: 'Members and roles', envs: 'Environments', wipe: 'Wipe the environment' },
});

export default defineFeature({
  id: 'team',
  i18n: [messages],
  routes: [
    { id: 'team.members', path: '/settings/members', access: { kind: 'role', minRole: 'admin' }, title: messages.ref('title'), component: () => import('./TeamPage') },
    // Q-39 / Q-51: environments are company-level; a limited admin may not edit them
    { id: 'team.environments', path: '/settings/environments', access: { kind: 'role', minRole: 'admin', unrestrictedScope: true }, title: messages.ref('envs'), component: () => import('./TeamPage') },
  ],
  navigation: [
    { id: 'team.nav', section: 'settings', label: messages.ref('title'), icon: Users, to: '/settings/members', order: 40 },
    { id: 'team.nav-envs', section: 'settings', label: messages.ref('envs'), icon: Plugs, to: '/settings/environments', order: 50 },
  ],
  commands: [
    { id: 'team.wipe', label: messages.ref('wipe'), minRole: 'admin', unrestrictedScope: true, action: { kind: 'run', run: () => undefined } },
  ],
});

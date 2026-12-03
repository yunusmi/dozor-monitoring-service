import { Key } from '@phosphor-icons/react/dist/ssr/Key';
import { Users } from '@phosphor-icons/react/dist/ssr/Users';
import { defineFeature } from '../../app/public';
import { messages } from './messages';
import { MEMBERS_PATH, TOKENS_PATH } from './paths';

export default defineFeature({
  id: 'team',
  i18n: [messages],
  routes: [
    // every member sees the list; changing it is offered to owner and admin only (the server decides again)
    { id: 'team.members', path: MEMBERS_PATH, access: { kind: 'role', minRole: 'viewer' }, title: messages.ref('membersTitle'), component: () => import('./TeamPage') },
    // tokens are an administrator's tool: nobody else may open the screen
    { id: 'team.tokens', path: TOKENS_PATH, access: { kind: 'role', minRole: 'admin' }, title: messages.ref('tokensTitle'), component: () => import('./TokensPage') },
  ],
  navigation: [
    { id: 'team.members', section: 'settings', label: messages.ref('navMembers'), icon: Users, to: MEMBERS_PATH, order: 40 },
    { id: 'team.tokens', section: 'settings', label: messages.ref('navTokens'), icon: Key, to: TOKENS_PATH, order: 41 },
  ],
});

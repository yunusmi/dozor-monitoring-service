import { Key } from '@phosphor-icons/react/dist/ssr/Key';
import { Users } from '@phosphor-icons/react/dist/ssr/Users';
import { defineFeature } from '../../app/public';
import { messages } from './messages';
import { MEMBERS_PATH, TOKENS_PATH } from './paths';

export default defineFeature({
  id: 'team',
  i18n: [messages],
  routes: [
    // Members, roles and tokens are company-level (rbac.ts members.manage, roles.manage, tokens.manage): a member limited to some
    // environments gets none of them. Q-57 (who may SEE the members) is open; until it is answered the list is company-level too,
    // like everything else rbac.ts keeps under `view`. Deny by default.
    { id: 'team.members', path: MEMBERS_PATH, access: { kind: 'role', minRole: 'viewer', unrestrictedScope: true }, title: messages.ref('membersTitle'), component: () => import('./TeamPage') },
    // tokens are an administrator's tool, without an environment restriction: nobody else may open the screen
    { id: 'team.tokens', path: TOKENS_PATH, access: { kind: 'role', minRole: 'admin', unrestrictedScope: true }, title: messages.ref('tokensTitle'), component: () => import('./TokensPage') },
  ],
  navigation: [
    { id: 'team.members', section: 'settings', label: messages.ref('navMembers'), icon: Users, to: MEMBERS_PATH, order: 40 },
    { id: 'team.tokens', section: 'settings', label: messages.ref('navTokens'), icon: Key, to: TOKENS_PATH, order: 41 },
  ],
});

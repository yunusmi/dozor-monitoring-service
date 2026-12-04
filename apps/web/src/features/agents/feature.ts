import { Cpu } from '@phosphor-icons/react/dist/ssr/Cpu';
import { defineFeature } from '../../app/public';
import { messages } from './messages';

export const AGENTS_PATH = '/agents';

export default defineFeature({
  id: 'agents',
  i18n: [messages],
  routes: [
    // Agents are company-level (rbac.ts `agents.manage` and `view`): a member limited to some environments gets nothing (Q-51, Q-57 open).
    // Seeing is for any role; the buttons that change something are gated again inside the screen. Deny by default.
    { id: 'agents.list', path: AGENTS_PATH, access: { kind: 'role', minRole: 'viewer', unrestrictedScope: true }, title: messages.ref('title'), component: () => import('./AgentsPage') },
  ],
  navigation: [{ id: 'agents.nav', section: 'product', label: messages.ref('nav'), icon: Cpu, to: AGENTS_PATH, order: 60 }],
});

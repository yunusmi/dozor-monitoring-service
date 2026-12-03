import { SquaresFour } from '@phosphor-icons/react/dist/ssr/SquaresFour';
import { defineFeature } from '../../app/public';
import { messages } from './messages';

export default defineFeature({
  id: 'overview',
  i18n: [messages],
  routes: [
    // every member sees the overview; the server returns only the environments the member's scope allows
    { id: 'overview.home', path: '/', access: { kind: 'role', minRole: 'viewer' }, title: messages.ref('title'), component: () => import('./OverviewPage') },
  ],
  navigation: [{ id: 'overview.nav', section: 'product', label: messages.ref('title'), icon: SquaresFour, to: '/', order: 10 }],
});

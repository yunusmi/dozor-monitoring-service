import { Cube } from '@phosphor-icons/react/dist/ssr/Cube';
import { defineFeature } from '../../../../features/contract';
import { defineMessages } from '../../../../i18n/messages';

export const messages = defineMessages('flaky', {
  ru: { title: 'Нестабильный', icon: 'Значок падает' },
  en: { title: 'Flaky', icon: 'Broken icon' },
});

/** An icon component that throws when rendered (R2-5): the fallback of the navigation must not use it again. */
function ThrowingIcon(): never {
  throw new Error('icon exploded');
}

export default defineFeature({
  id: 'flaky',
  i18n: [messages],
  routes: [
    { id: 'flaky.home', path: '/flaky', access: { kind: 'role', minRole: 'viewer' }, title: messages.ref('title'), component: () => import('./FlakyPage') },
    { id: 'flaky.icon', path: '/flaky/icon', access: { kind: 'role', minRole: 'viewer' }, title: messages.ref('icon'), component: () => import('./FlakyPage') },
  ],
  navigation: [
    {
      id: 'flaky.nav', section: 'product', label: messages.ref('title'), icon: Cube, to: '/flaky', order: 36,
      // a feature's badge hook that throws: it must cost this entry its badge, never the shell
      useBadge: () => { throw new Error('badge exploded'); },
    },
    { id: 'flaky.nav-icon', section: 'product', label: messages.ref('icon'), icon: ThrowingIcon, to: '/flaky/icon', order: 37 },
  ],
});

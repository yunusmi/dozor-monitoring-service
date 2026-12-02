import { BellRinging } from '@phosphor-icons/react/dist/ssr/BellRinging';
import { Broadcast } from '@phosphor-icons/react/dist/ssr/Broadcast';
import { Buildings } from '@phosphor-icons/react/dist/ssr/Buildings';
import { CalendarDots } from '@phosphor-icons/react/dist/ssr/CalendarDots';
import { ClockCounterClockwise } from '@phosphor-icons/react/dist/ssr/ClockCounterClockwise';
import { Cpu } from '@phosphor-icons/react/dist/ssr/Cpu';
import { Cube } from '@phosphor-icons/react/dist/ssr/Cube';
import { GearSix } from '@phosphor-icons/react/dist/ssr/GearSix';
import { Key } from '@phosphor-icons/react/dist/ssr/Key';
import { LockKey } from '@phosphor-icons/react/dist/ssr/LockKey';
import { Plugs } from '@phosphor-icons/react/dist/ssr/Plugs';
import { Pulse } from '@phosphor-icons/react/dist/ssr/Pulse';
import { SlidersHorizontal } from '@phosphor-icons/react/dist/ssr/SlidersHorizontal';
import { Users } from '@phosphor-icons/react/dist/ssr/Users';
import { defineFeature, type FeatureRoute, type NavEntry } from '../../../features/contract';
import { defineMessages } from '../../../i18n/messages';

/** The rest of the menu of the mockups (README "Оболочки экранов"): pages that only say they are not built yet. */
export const messages = defineMessages('sections', {
  ru: {
    services: 'Сервисы', oncall: 'Дежурства', statusPages: 'Статус-страницы', agents: 'Агенты', settings: 'Настройки',
    checks: 'Все проверки', rules: 'Правила алертов', notifications: 'Уведомления', members: 'Участники и роли', tokens: 'API-токены',
    secrets: 'Секреты', integrations: 'Окружения и интеграции', company: 'Компания', audit: 'Журнал действий',
    soon: 'Раздел появится позже', soonText: 'Это демонстрация оболочки панели: здесь будет экран задачи, которую делает другой исполнитель.',
  },
  en: {
    services: 'Services', oncall: 'On-call', statusPages: 'Status pages', agents: 'Agents', settings: 'Settings',
    checks: 'All checks', rules: 'Alert rules', notifications: 'Notifications', members: 'Members and roles', tokens: 'API tokens',
    secrets: 'Secrets', integrations: 'Environments and integrations', company: 'Company', audit: 'Audit log',
    soon: 'This section comes later', soonText: 'This is a demonstration of the panel shell: the screen of this section belongs to another task.',
  },
});

type Key_ = Parameters<typeof messages.ref>[0];
const page = () => import('./SectionPage');
const route = (slug: string, path: string, key: Key_): FeatureRoute => ({
  id: `sections.${slug}`, path, access: { kind: 'role', minRole: 'viewer' }, title: messages.ref(key), component: page,
});
const nav = (slug: string, path: string, key: Key_, icon: NavEntry['icon'], order: number, section: NavEntry['section']): NavEntry => ({
  id: `sections.nav-${slug}`, section, label: messages.ref(key), icon, to: path, order,
});

export default defineFeature({
  id: 'sections',
  i18n: [messages],
  routes: [
    route('services', '/services', 'services'), route('oncall', '/oncall', 'oncall'), route('status-pages', '/status-pages', 'statusPages'),
    route('agents', '/agents', 'agents'), route('settings', '/settings', 'settings'),
    route('checks', '/settings/checks', 'checks'), route('rules', '/settings/rules', 'rules'), route('notifications', '/settings/notifications', 'notifications'),
    route('members', '/settings/members', 'members'), route('tokens', '/settings/tokens', 'tokens'), route('secrets', '/settings/secrets', 'secrets'),
    route('integrations', '/settings/integrations', 'integrations'), route('company', '/settings/company', 'company'), route('audit', '/settings/audit', 'audit'),
  ],
  navigation: [
    nav('services', '/services', 'services', Cube, 20, 'product'), nav('oncall', '/oncall', 'oncall', CalendarDots, 40, 'product'),
    nav('status-pages', '/status-pages', 'statusPages', Broadcast, 50, 'product'), nav('agents', '/agents', 'agents', Cpu, 60, 'product'),
    nav('settings', '/settings', 'settings', GearSix, 70, 'product'),
    nav('checks', '/settings/checks', 'checks', Pulse, 10, 'settings'), nav('rules', '/settings/rules', 'rules', SlidersHorizontal, 20, 'settings'),
    nav('notifications', '/settings/notifications', 'notifications', BellRinging, 30, 'settings'), nav('members', '/settings/members', 'members', Users, 40, 'settings'),
    nav('tokens', '/settings/tokens', 'tokens', Key, 50, 'settings'), nav('secrets', '/settings/secrets', 'secrets', LockKey, 60, 'settings'),
    nav('integrations', '/settings/integrations', 'integrations', Plugs, 70, 'settings'), nav('company', '/settings/company', 'company', Buildings, 80, 'settings'),
    nav('audit', '/settings/audit', 'audit', ClockCounterClockwise, 90, 'settings'),
  ],
});

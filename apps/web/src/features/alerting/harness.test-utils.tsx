// Test harness of the alerting feature: the real app (router, session, shell, i18n) with the feature under test, one `probe` page that
// shows a screen on a source the test brings, and an `elsewhere` page to leave to.
import type { ComponentType } from 'react';
import type { ModuleLoaders } from '../../app/features/registry';
import { defineFeature, defineMessages } from '../../app/public';
import { renderApp, snapshotWithRole, type TestAppOptions } from '../../app/test/helpers';
import type { SessionEnvironment } from '../../app/session/types';
import { IntegrationsView } from './IntegrationsPage';
import { NotificationsView } from './NotificationsPage';
import { RulesView } from './RulesPage';
import { TemplatesView } from './TemplatesPage';
import type { AlertingSource } from './source';

export type Screen = 'rules' | 'notifications' | 'templates' | 'integrations';
const VIEWS: Record<Screen, ComponentType<{ source: AlertingSource }>> = { rules: RulesView, notifications: NotificationsView, templates: TemplatesView, integrations: IntegrationsView };

const probeMessages = defineMessages('alerting-probe', { ru: { title: 'Проба', away: 'Другая страница' }, en: { title: 'Probe', away: 'Elsewhere' } });
const holder: { source: AlertingSource | null; screen: Screen } = { source: null, screen: 'rules' };

function Probe() {
  const View = VIEWS[holder.screen];
  return holder.source === null ? null : <View source={holder.source} />;
}

const loaders: ModuleLoaders = {
  '/src/features/alerting/feature.ts': () => import('./feature'),
  '/src/features/alerting-probe/feature.ts': () =>
    Promise.resolve({
      default: defineFeature({
        id: 'alerting-probe',
        i18n: [probeMessages],
        routes: [
          { id: 'alerting-probe.page', path: '/probe', access: { kind: 'role', minRole: 'viewer' }, title: probeMessages.ref('title'), component: () => Promise.resolve({ default: Probe }) },
          { id: 'alerting-probe.away', path: '/elsewhere', access: { kind: 'role', minRole: 'viewer' }, title: probeMessages.ref('away'), component: () => Promise.resolve({ default: () => <p>elsewhere-page</p> }) },
        ],
      }),
    }),
};

export interface Member {
  role: string;
  unrestrictedScope?: boolean;
  locale?: 'ru' | 'en';
  environments?: readonly SessionEnvironment[];
}

export function renderScreen(screen: Screen, source: AlertingSource, member: Member, options: TestAppOptions = {}) {
  holder.source = source;
  holder.screen = screen;
  const extra = { unrestrictedScope: member.unrestrictedScope ?? true, ...(member.environments === undefined ? {} : { environments: member.environments }) };
  const base = snapshotWithRole(member.role, extra);
  const snapshot = member.locale === undefined ? base : { ...base, user: { ...base.user, locale: member.locale } };
  return renderApp({ path: '/probe', ...options, fake: { snapshot }, boot: { loaders, ...options.boot } });
}

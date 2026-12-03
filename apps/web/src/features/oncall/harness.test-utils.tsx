// Test harness of the oncall feature: the real app (router, session, shell, i18n) with one probe page that shows the screen on a source.
import type { ModuleLoaders } from '../../app/features/registry';
import { defineFeature, defineMessages } from '../../app/public';
import { renderApp, snapshotWithRole, type TestAppOptions } from '../../app/test/helpers';
import { OnCallView } from './OnCallPage';
import type { OnCallSource } from './source';

const probeMessages = defineMessages('oncall-probe', { ru: { title: 'Проба' }, en: { title: 'Probe' } });
const holder: { source: OnCallSource | null; now: () => number } = { source: null, now: Date.now };

const loaders: ModuleLoaders = {
  '/src/features/oncall-probe/feature.ts': () =>
    Promise.resolve({
      default: defineFeature({
        id: 'oncall-probe',
        i18n: [probeMessages],
        routes: [
          {
            id: 'oncall-probe.page',
            path: '/probe',
            access: { kind: 'role', minRole: 'viewer' },
            title: probeMessages.ref('title'),
            component: () => Promise.resolve({ default: () => (holder.source === null ? null : <OnCallView source={holder.source} now={holder.now} />) }),
          },
        ],
      }),
    }),
};

export interface Member {
  role: string;
  unrestrictedScope?: boolean;
  locale?: 'ru' | 'en';
  timezone?: string;
}

export function renderOnCall(source: OnCallSource, member: Member, now: () => number, options: TestAppOptions = {}) {
  holder.source = source;
  holder.now = now;
  const base = snapshotWithRole(member.role, { unrestrictedScope: member.unrestrictedScope ?? true });
  const snapshot = { ...base, user: { ...base.user, ...(member.locale === undefined ? {} : { locale: member.locale }), ...(member.timezone === undefined ? {} : { timezone: member.timezone }) } };
  return renderApp({ path: '/probe', ...options, fake: { snapshot }, boot: { loaders, ...options.boot } });
}

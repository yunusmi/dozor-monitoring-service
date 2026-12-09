// Test harness of the oncall feature: the real app (router, session, shell, i18n) with one probe page that shows the screen on a source,
// or (`renderOnCallHttp`) the real page on the real HTTP source, with a fake `fetch` as the server.
import type { ModuleLoaders } from '../../app/features/registry';
import { defineFeature, defineMessages } from '../../app/public';
import { renderApp, snapshotWithRole, type TestAppOptions } from '../../app/test/helpers';
import OnCallPage, { OnCallView } from './OnCallPage';
import type { OnCallSource } from './source';

const probeMessages = defineMessages('oncall-probe', { ru: { title: 'Проба' }, en: { title: 'Probe' } });
const holder: { source: OnCallSource | 'http' | null; now: () => number } = { source: null, now: Date.now };

function Probe() {
  if (holder.source === null) return null;
  return holder.source === 'http' ? <OnCallPage /> : <OnCallView source={holder.source} now={holder.now} />;
}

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
            component: () => Promise.resolve({ default: Probe }),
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

function snapshotOf(member: Member) {
  const base = snapshotWithRole(member.role, { unrestrictedScope: member.unrestrictedScope ?? true });
  return { ...base, user: { ...base.user, ...(member.locale === undefined ? {} : { locale: member.locale }), ...(member.timezone === undefined ? {} : { timezone: member.timezone }) } };
}

export function renderOnCall(source: OnCallSource, member: Member, now: () => number, options: TestAppOptions = {}) {
  holder.source = source;
  holder.now = now;
  return renderApp({ path: '/probe', ...options, fake: { snapshot: snapshotOf(member) }, boot: { loaders, ...options.boot } });
}

/** The real page (`createHttpOnCallSource` on the app's API client, the real clock); `fetchFn` answers as the server. */
export function renderOnCallHttp(fetchFn: typeof fetch, member: Member, options: TestAppOptions = {}) {
  holder.source = 'http';
  holder.now = Date.now;
  return renderApp({ path: '/probe', ...options, fake: { snapshot: snapshotOf(member) }, boot: { loaders, fetch: fetchFn, ...options.boot } });
}

// Test harness of the services feature: the real app (router, session, shell, i18n) with the feature under test and one `svc-probe`
// feature whose routes show the screens on a source the test brings.
import { useParams } from '@tanstack/react-router';
import type { ModuleLoaders } from '../../app/features/registry';
import { defineFeature, defineMessages } from '../../app/public';
import { renderApp, snapshotWithRole, type TestAppOptions } from '../../app/test/helpers';
import type { SessionEnvironment } from '../../app/session/types';
import { ServicesView } from './ServicesPage';
import { ServiceView } from './ServicePage';
import { NewServiceView } from './NewServicePage';
import { createFakeServiceOpsSource } from '../deploys/fake';
import type { ServiceOpsSource } from '../deploys/source';
import { FAKE_ENVS } from './fake';
import type { ServicesSource } from './source';

const probeMessages = defineMessages('svc-probe', { ru: { title: 'Проба' }, en: { title: 'Probe' } });
const holder: { source: ServicesSource | null; deploys: ServiceOpsSource; now?: Date | undefined } = { source: null, deploys: createFakeServiceOpsSource() };

function One() {
  const params: unknown = useParams({ strict: false });
  const serviceId = typeof params === 'object' && params !== null && 'serviceId' in params && typeof params.serviceId === 'string' ? params.serviceId : null;
  return holder.source === null || serviceId === null ? null : <ServiceView source={holder.source} deploys={holder.deploys} serviceId={serviceId} listPath="/probe" {...(holder.now === undefined ? {} : { now: holder.now })} />;
}

const loaders: ModuleLoaders = {
  '/src/features/services/feature.ts': () => import('./feature'),
  '/src/features/svc-probe/feature.ts': () =>
    Promise.resolve({
      default: defineFeature({
        id: 'svc-probe',
        i18n: [probeMessages],
        routes: [
          { id: 'svc-probe.list', path: '/probe', access: { kind: 'role', minRole: 'viewer' }, title: probeMessages.ref('title'), component: () => Promise.resolve({ default: () => (holder.source === null ? null : <ServicesView source={holder.source} />) }) },
          { id: 'svc-probe.new', path: '/probe/new', access: { kind: 'role', minRole: 'viewer' }, title: probeMessages.ref('title'), component: () => Promise.resolve({ default: () => (holder.source === null ? null : <NewServiceView source={holder.source} />) }) },
          { id: 'svc-probe.one', path: '/probe/$serviceId', access: { kind: 'role', minRole: 'viewer' }, title: probeMessages.ref('title'), component: () => Promise.resolve({ default: One }) },
        ],
      }),
    }),
};

export interface Member {
  role: string;
  unrestrictedScope?: boolean;
  locale?: 'ru' | 'en';
  environments?: readonly SessionEnvironment[];
  /** The clock of the service page (default: real time). */
  now?: Date | undefined;
  /** The source of the Deploys tab (default: the fake of features/deploys with its sample rows). */
  deploys?: ServiceOpsSource;
}

export function renderServices(source: ServicesSource, member: Member, path: string, options: TestAppOptions = {}) {
  holder.source = source;
  holder.now = member.now;
  holder.deploys = member.deploys ?? createFakeServiceOpsSource();
  const extra = { unrestrictedScope: member.unrestrictedScope ?? true, environments: member.environments ?? FAKE_ENVS.map((e) => ({ id: e.id, key: e.key, name: e.key })) };
  const base = snapshotWithRole(member.role, extra);
  const snapshot = member.locale === undefined ? base : { ...base, user: { ...base.user, locale: member.locale } };
  return renderApp({ path, ...options, fake: { snapshot }, boot: { loaders, ...options.boot } });
}

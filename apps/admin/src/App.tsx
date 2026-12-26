import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { Buildings } from '@phosphor-icons/react/dist/ssr/Buildings';
import { ChartBar } from '@phosphor-icons/react/dist/ssr/ChartBar';
import { Globe } from '@phosphor-icons/react/dist/ssr/Globe';
import { Heartbeat } from '@phosphor-icons/react/dist/ssr/Heartbeat';
import { Megaphone } from '@phosphor-icons/react/dist/ssr/Megaphone';
import { Scroll } from '@phosphor-icons/react/dist/ssr/Scroll';
import { DozorMark } from '@dozor/ui/brand';
import { WarningOctagon } from '@phosphor-icons/react/dist/ssr/WarningOctagon';
import { useState, type ReactNode } from 'react';
import { Button } from '@dozor/ui/button';
import { Sidebar, SidebarItem } from '@dozor/ui/shell';
import type { AdminApi } from './api/types';
import { SessionProvider, useSession } from './auth/Session';
import { I18nProvider, useI18n } from './i18n/I18n';
import type { Locale, MessageKey } from './i18n/messages';
import { AbusePage } from './pages/AbusePage';
import { CompaniesPage } from './pages/CompaniesPage';
import { HealthPage } from './pages/HealthPage';
import { LoadPage } from './pages/LoadPage';
import { AuditPage } from './pages/AuditPage';
import { NotAvailablePage } from './pages/NotAvailable';
import { RegionsPage } from './pages/RegionsPage';
import { SignInPage } from './pages/SignInPage';

export type Section = 'companies' | 'load' | 'regions' | 'abuse' | 'announcements' | 'audit' | 'health';

/** The sections of the Q5 sidebar in its order, and Q4 (health) after them. */
const SECTIONS: readonly { readonly id: Section; readonly label: MessageKey; readonly icon: ReactNode }[] = [
  { id: 'companies', label: 'nav.companies', icon: <Buildings size={16} /> },
  { id: 'load', label: 'nav.load', icon: <ChartBar size={16} /> },
  { id: 'regions', label: 'nav.regions', icon: <Globe size={16} /> },
  { id: 'abuse', label: 'nav.abuse', icon: <WarningOctagon size={16} /> },
  { id: 'announcements', label: 'nav.announcements', icon: <Megaphone size={16} /> },
  { id: 'audit', label: 'nav.audit', icon: <Scroll size={16} /> },
  { id: 'health', label: 'nav.health', icon: <Heartbeat size={16} /> },
];

function Page({ section }: { section: Section }) {
  switch (section) {
    case 'companies':
      return <CompaniesPage />;
    case 'load':
      return <LoadPage />;
    case 'abuse':
      return <AbusePage />;
    case 'health':
      return <HealthPage />;
    case 'regions':
      return <RegionsPage />;
    case 'audit':
      return <AuditPage />;
    case 'announcements':
      return <NotAvailablePage section={section} />;
  }
}

function Shell() {
  const { t, locale, setLocale } = useI18n();
  const { signOut } = useSession();
  const [section, setSection] = useState<Section>('companies');
  const other: Locale = locale === 'ru' ? 'en' : 'ru';
  return (
    <div className="adm-shell">
      <Sidebar label={t('app.nav')}>
        <div className="adm-brand">
          <DozorMark size={18} />
          <span>{t('app.title')}</span>
        </div>
        {SECTIONS.map((item) => (
          <SidebarItem
            key={item.id}
            icon={item.icon}
            label={t(item.label)}
            active={section === item.id}
            onClick={() => {
              setSection(item.id);
            }}
          />
        ))}
        <div className="adm-side-foot">
          <Button variant="ghost" lang={other} aria-label={`${t('app.language')}: ${other}`} onClick={() => { setLocale(other); }}>
            {other.toUpperCase()}
          </Button>
          <Button variant="ghost" onClick={() => { signOut(); }}>
            {t('app.signOut')}
          </Button>
        </div>
      </Sidebar>
      <main className="adm-main">
        <Page section={section} />
      </main>
    </div>
  );
}

function Gate() {
  const { credential } = useSession();
  return credential === null ? <SignInPage /> : <Shell />;
}

/** The operator panel. A separate app: it has its own session (an operator key in memory) and shares nothing with the tenant app. */
export function App({ api, initialLocale }: { api: AdminApi; initialLocale?: Locale }) {
  // One client per mounted app; no retries: a failed request shows an error with "retry". A change is never retried by itself.
  const [client] = useState(
    () => new QueryClient({ defaultOptions: { queries: { retry: false, refetchOnWindowFocus: false }, mutations: { retry: false } } }),
  );
  return (
    <QueryClientProvider client={client}>
      <I18nProvider {...(initialLocale === undefined ? {} : { initialLocale })}>
        <SessionProvider api={api}>
          <Gate />
        </SessionProvider>
      </I18nProvider>
    </QueryClientProvider>
  );
}

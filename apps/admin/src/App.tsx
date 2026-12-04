import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { Buildings } from '@phosphor-icons/react/dist/ssr/Buildings';
import { Heartbeat } from '@phosphor-icons/react/dist/ssr/Heartbeat';
import { ShieldStar } from '@phosphor-icons/react/dist/ssr/ShieldStar';
import { useState } from 'react';
import { Button } from '@dozor/ui/button';
import { Sidebar, SidebarItem } from '@dozor/ui/shell';
import type { AdminApi } from './api/types';
import { SessionProvider, useSession } from './auth/Session';
import { I18nProvider, useI18n } from './i18n/I18n';
import type { Locale } from './i18n/messages';
import { CompaniesPage } from './pages/CompaniesPage';
import { HealthPage } from './pages/HealthPage';
import { SignInPage } from './pages/SignInPage';

type Section = 'companies' | 'health';

function Shell() {
  const { t, locale, setLocale } = useI18n();
  const { signOut } = useSession();
  const [section, setSection] = useState<Section>('companies');
  const other: Locale = locale === 'ru' ? 'en' : 'ru';
  return (
    <div className="adm-shell">
      <Sidebar label={t('app.nav')}>
        <div className="adm-brand">
          <ShieldStar size={18} weight="fill" aria-hidden="true" />
          <span>{t('app.title')}</span>
        </div>
        <SidebarItem icon={<Buildings size={16} />} label={t('nav.companies')} active={section === 'companies'} onClick={() => { setSection('companies'); }} />
        <SidebarItem icon={<Heartbeat size={16} />} label={t('nav.health')} active={section === 'health'} onClick={() => { setSection('health'); }} />
        <div className="adm-side-foot">
          <Button variant="ghost" lang={other} aria-label={`${t('app.language')}: ${other}`} onClick={() => { setLocale(other); }}>
            {other.toUpperCase()}
          </Button>
          <Button variant="ghost" onClick={() => { signOut(); }}>
            {t('app.signOut')}
          </Button>
        </div>
      </Sidebar>
      <main className="adm-main">{section === 'companies' ? <CompaniesPage /> : <HealthPage />}</main>
    </div>
  );
}

function Gate() {
  const { credential } = useSession();
  return credential === null ? <SignInPage /> : <Shell />;
}

/** The operator panel. A separate app: it has its own session (an operator key in memory) and shares nothing with the tenant app. */
export function App({ api, initialLocale }: { api: AdminApi; initialLocale?: Locale }) {
  // One client per mounted app; no retries: a failed request shows an error with "retry".
  const [client] = useState(() => new QueryClient({ defaultOptions: { queries: { retry: false, refetchOnWindowFocus: false } } }));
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

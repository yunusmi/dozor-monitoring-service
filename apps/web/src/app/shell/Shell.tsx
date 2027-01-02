import { Banner } from '@dozor/ui/banner';
import { DozorLogo, DozorMark } from '@dozor/ui/brand';
import { Button, IconButton } from '@dozor/ui/button';
import { Drawer } from '@dozor/ui/drawer';
import { IconRail, IconRailItem, Sidebar, SidebarItem, TopBar } from '@dozor/ui/shell';
import { Tag } from '@dozor/ui/tag';
import { ArrowLeft } from '@phosphor-icons/react/dist/ssr/ArrowLeft';
import { List } from '@phosphor-icons/react/dist/ssr/List';
import { Warning } from '@phosphor-icons/react/dist/ssr/Warning';
import { ShieldCheck } from '@phosphor-icons/react/dist/ssr/ShieldCheck';
import { Outlet, useRouter, useRouterState } from '@tanstack/react-router';
import { Fragment, Suspense, createContext, lazy, useContext, useEffect, useMemo, useRef, useState, useSyncExternalStore } from 'react';
import { useQueryClient } from '@tanstack/react-query';
import { OfflineBanner } from '../../features/states/Banners';
import { Boundary } from '../Boundary';
import { appMessages } from '../i18n/app-messages';
import { ErrorPage, PendingPage } from '../router/pages';
import { usePageTitle } from '../router/title';
import { useServices, useSessionState } from '../services';
import { SECOND_FACTOR_SETUP_PATH } from '../session/second-factor';
import { StatusFavicon } from './favicon';
import { shellMessages } from './shell-messages';
import { ShellSlotContext, useLayout, type Layout } from './layout';
import { useSettingsReturn } from './settings-return';
import './settings.css';
import { NavItem, ProfileLink, SETTINGS_ENTRY_ID, settingsGroups, envSwitchTarget, useLinkClick, useNavModel } from './nav';
import { OnCall, PreferenceButtons } from './OnCall';
import { Palette } from './Palette';
import { ProfileMenu, Switcher } from './ScopeMenu';
import { MAIN_ID } from '../router/RouteEffects';

interface ScopeParts {
  readonly user: string;
  readonly company: string;
  readonly role: string;
  readonly unrestricted: boolean;
  readonly env: string;
}

/** After this long a switch that is still running is announced as slow (with a retry); it is NOT failed, the navigation goes on. */
const GATE_SLOW_MS = 10_000;

// M13 desktop alerts, the T-559 incident card and its offer of notifications: one lazy chunk (the first download has a budget).
const ShellLive = lazy(() => import('./live').then((m) => ({ default: m.ShellLive })));
const ShellNotifyPrompt = lazy(() => import('./live').then((m) => ({ default: m.ShellNotifyPrompt })));

const PaletteContext = createContext<{ readonly open: () => void }>({ open: () => undefined });

/** For a page header's "Search ⌘K" button. */
export function useOpenPalette(): () => void {
  return useContext(PaletteContext).open;
}

function Brand({ label, onNavigate, large = false }: { label: string; onNavigate?: () => void; large?: boolean }) {
  const click = useLinkClick(onNavigate);
  return (
    <a href="/" className={large ? 'app-brand app-brand-large' : 'app-brand'} aria-label={label} onClick={click('/')}>
      <DozorLogo height={large ? 26 : 24} />
    </a>
  );
}

function NavGroup({ layout, onNavigate, openSections, sections }: {
  layout: Layout | 'drawer';
  onNavigate?: () => void;
  openSections?: () => void;
  sections?: boolean;
}) {
  const model = useNavModel();
  const t = appMessages.useT();
  const labels = shellMessages.useT();
  const settings = sections || model.settingsMode;
  const variant = layout === 'rail' ? 'rail' : layout === 'drawer' ? 'drawer' : 'sidebar';
  const item = (entry: (typeof model.product)[number]) => entry.id === SETTINGS_ENTRY_ID && openSections ? (
    <SidebarItem key={entry.id} touch icon={<entry.icon size={20} aria-hidden="true" />} label={t('navSettings')} onClick={openSections} />
  ) : (
    <NavItem key={entry.id} entry={entry} active={model.active?.id === entry.id} variant={variant} {...(onNavigate ? { onNavigate } : {})} />
  );
  if (settings) return settingsGroups(model.settings).map(({ label, entries }) => (
    <div key={label} role="group" aria-label={labels(label)} className="app-nav-group">
      {layout !== 'rail' && <span className="app-settings-label" aria-hidden="true">{labels(label)}</span>}
      {entries.map(item)}
    </div>
  ));
  return (
    <div className="app-nav-group" role="group" aria-label={t('navProduct')}>
      {model.product.map(item)}
    </div>
  );
}

/**
 * The banner slot above the page: what is true of the whole app, not of one screen. Today: no network (shown only while the browser has
 * none; "retry" asks the data again) and features that failed to load. Quiet when there is nothing to say.
 */
/**
 * T-382: a company refused the person for a missing second factor; the app has sent them to the setup. Shown until they leave the setup
 * page (the next refused company call raises it again).
 */
function SecondFactorBanner() {
  const t = appMessages.useT();
  const { secondFactor } = useServices();
  const raised = useSyncExternalStore(secondFactor.subscribe, secondFactor.isRaised, secondFactor.isRaised);
  const pathname = useRouterState({ select: (s) => s.location.pathname });
  useEffect(() => {
    if (pathname !== SECOND_FACTOR_SETUP_PATH) secondFactor.clear();
  }, [pathname, secondFactor]);
  if (!raised) return null;
  return (
    <Banner tone="notice" announce="polite" icon={<ShieldCheck size={18} />} title={t('secondFactorTitle')}>
      {t('secondFactorText')}
    </Banner>
  );
}

function ShellBanners({ failed, scopeKey }: { failed: number; scopeKey: string }) {
  const t = appMessages.useT();
  const router = useRouter();
  const queryClient = useQueryClient();
  return (
    <div className="app-banners">
      <SecondFactorBanner />
      <Boundary fallback={null} resetKey={scopeKey}>
        <Suspense fallback={null}><ShellNotifyPrompt /></Suspense>
      </Boundary>
      <OfflineBanner onRetry={() => { void router.invalidate(); void queryClient.refetchQueries({ type: 'active' }); }} />
      {failed > 0 && (
        <Banner
          tone="notice"
          icon={<Warning size={18} />}
          title={t('brokenFeatures', { count: failed })}
          action={<Button variant="secondary" onClick={() => { window.location.reload(); }}>{t('reload')}</Button>}
        />
      )}
    </div>
  );
}

function Back({ target, layout }: { target: string; layout: Layout }) {
  const router = useRouter();
  const label = shellMessages.useT()('back');
  const icon = <ArrowLeft size={layout === 'wide' ? 18 : 22} aria-hidden="true" />;
  const go = () => { void router.navigate({ href: target }); };
  if (layout === 'narrow') return <IconButton variant="ghost" className="app-burger" label={label} icon={icon} onClick={go} />;
  if (layout === 'rail') return <IconRailItem label={label} icon={icon} onClick={go} />;
  return <SidebarItem className="app-settings-back" label={label} icon={icon} onClick={go} />;
}

function WideSidebar({ target }: { target: string }) {
  const t = appMessages.useT();
  const model = useNavModel();
  return (
    <Sidebar label={model.settingsMode ? t('navSettings') : t('navProduct')} className={model.settingsMode ? 'app-sidebar app-sidebar-settings' : 'app-sidebar'}>
      {model.settingsMode ? (
        <>
          <Back target={target} layout="wide" />
          <span className="app-settings-title">{t('settingsHeading')}</span>
        </>
      ) : <><Brand label={t('brand')} /><Switcher /></>}
      <NavGroup layout="wide" />
      <div className="app-side-bottom">
        {!model.settingsMode && <OnCall />}
        {!model.settingsMode && <ProfileLink />}
        <PreferenceButtons />
      </div>
    </Sidebar>
  );
}

function RailBar({ target, settings }: { target: string; settings: boolean }) {
  const t = appMessages.useT();
  const click = useLinkClick();
  return (
    <IconRail label={t('navRail')} className="app-rail">
      {settings ? <Back target={target} layout="rail" /> :
        <a href="/" className="app-rail-mark" aria-label={t('brand')} onClick={click('/')}><DozorMark size={28} /></a>}
      <NavGroup layout="rail" />
      <div className="app-rail-bottom"><ProfileMenu /></div>
    </IconRail>
  );
}

export function Shell() {
  const t = appMessages.useT();
  const tShell = shellMessages.useT();
  const state = useSessionState();
  const { registry } = useServices();
  const layout = useLayout();
  const router = useRouter();
  const title = usePageTitle();
  const [drawer, setDrawer] = useState(false);
  const [sections, setSections] = useState(false);
  const closeDrawer = () => { setDrawer(false); setSections(false); };
  const [palette, setPalette] = useState(false);
  const [slot, setSlot] = useState<HTMLElement | null>(null);

  const model = useNavModel();
  const modelRef = useRef(model);
  modelRef.current = model;
  const drawerOpen = useRef(false);
  drawerOpen.current = drawer;

  // WHO is looking, at WHICH company and environment, with WHICH rights. What is on screen belongs to `ready`: when any of these changes
  // (a company or an environment is chosen, or a background probe finds another account or a changed role or scope) the old page, its
  // entity id, its form and its data must not stay under the new header, and the guards must run again. Nothing is rendered until they have.
  const auth = state.status === 'authenticated' ? state : null;
  const parts: ScopeParts = {
    user: auth?.snapshot.user.id ?? '',
    company: auth?.company?.id ?? '',
    role: auth?.company?.role ?? '',
    unrestricted: auth?.company?.unrestrictedScope === true,
    env: auth?.environment?.id ?? '',
  };
  const scopeKey = JSON.stringify(parts);
  const [ready, setReady] = useState<{ key: string; parts: ScopeParts }>({ key: scopeKey, parts });
  const targetPath = useSettingsReturn(model.settingsMode, JSON.stringify([parts.user, parts.company, parts.env]), ready.key === scopeKey);
  const [gateError, setGateError] = useState<unknown>(null);
  const [attempt, setAttempt] = useState(0);
  const [slow, setSlow] = useState(false);
  const partsRef = useRef(parts);
  partsRef.current = parts;
  const authenticated = auth !== null;
  useEffect(() => {
    // Signed out or reloading: this is not a switch of scope, and the router is busy sending the user to sign-in with a return address.
    if (!authenticated || ready.key === scopeKey) return undefined;
    let cancelled = false;
    const now = partsRef.current;
    // Another person or company: back to the start (nothing of the old one is meaningful). Another environment: a page with a static
    // address stays (its data is read again); out of an entity page (an id belongs to one environment) to the section it is in, which
    // for a screen without a menu entry is its parent section (SECTION_OF). Only a role or scope change: stay, the guards decide.
    const target = ready.parts.user !== now.user || ready.parts.company !== now.company
      ? '/'
      : ready.parts.env !== now.env ? envSwitchTarget(registry, router.state.location.pathname, modelRef.current.active) : null;
    setSlow(false);
    // A page chunk that is merely SLOW is not a failure: while the navigation runs there is no error screen. After a while the user
    // is told it takes long and may retry; the navigation that was running is not abandoned (its result is used if it arrives).
    const slowTimer = setTimeout(() => { if (!cancelled) setSlow(true); }, GATE_SLOW_MS);
    void (async () => {
      try {
        if (target !== null) await router.navigate({ to: target });
        await router.invalidate();
        if (cancelled) return;
        setGateError(null);
        setReady({ key: scopeKey, parts: now });
      } catch (error) {
        // NOT opened on the old page: the user sees a failure with a retry, never the old company's page under the new header.
        // Reported ONCE: by the error screen that shows it (ErrorPage reports what it displays). A superseded attempt that fails later
        // is dropped here, so nobody is told about it twice or at all.
        if (cancelled) return;
        setGateError(error);
      } finally {
        clearTimeout(slowTimer);
      }
    })();
    return () => {
      cancelled = true;
      clearTimeout(slowTimer);
    };
  }, [router, registry, ready, scopeKey, authenticated, attempt]);
  // A choice made inside the drawer ends with the drawer closed (the page behind it is being replaced).
  useEffect(() => {
    closeDrawer();
  }, [scopeKey]);
  useEffect(() => {
    if (layout !== 'narrow') closeDrawer();
  }, [layout]);
  useEffect(() => {
    const onKey = (e: KeyboardEvent): void => {
      if ((e.metaKey || e.ctrlKey) && !e.altKey && e.key.toLowerCase() === 'k') {
        e.preventDefault();
        // not over the open drawer: two modal layers on top of each other trap focus in the wrong one
        if (drawerOpen.current) return;
        setPalette((open) => !open);
      }
    };
    document.addEventListener('keydown', onKey);
    return () => { document.removeEventListener('keydown', onKey); };
  }, []);

  const paletteApi = useMemo(() => ({ open: () => { setPalette(true); } }), []);
  const slotValue = useMemo(() => ({ layout, element: slot }), [layout, slot]);

  if (state.status !== 'authenticated') return <PendingPage />;

  const failed = registry.failures.length;
  const main = (
    <main id={MAIN_ID} tabIndex={-1} className="app-main">
      <ShellBanners failed={failed} scopeKey={scopeKey} />
      {gateError !== null ? (
        <ErrorPage error={gateError} reset={() => { setGateError(null); setAttempt((n) => n + 1); }} />
      ) : ready.key === scopeKey ? (
        <Fragment key={ready.key}>
          <Outlet />
        </Fragment>
      ) : (
        <>
          <PendingPage />
          {slow && (
            <div className="app-slow">
              <p className="dz-text-muted">{t('slowSwitch')}</p>
              <Button variant="secondary" onClick={() => { setAttempt((n) => n + 1); }}>{t('retry')}</Button>
            </div>
          )}
        </>
      )}
    </main>
  );

  return (
    <PaletteContext value={paletteApi}>
      <ShellSlotContext value={slotValue}>
        <div className={`app-shell app-shell-${layout}`}>
          {layout === 'wide' && <WideSidebar target={targetPath} />}
          {layout === 'rail' && <RailBar target={targetPath} settings={model.settingsMode} />}
          <div className="app-column">
            {layout === 'narrow' && (
              <TopBar
                leading={model.settingsMode ? <Back target={targetPath} layout="narrow" /> :
                  <IconButton
                    variant="ghost"
                    className="app-burger"
                    label={t('openMenu')}
                    aria-expanded={drawer}
                    icon={<List size={22} aria-hidden="true" />}
                    onClick={() => { setDrawer(true); }}
                  />
                }
                title={title ?? t('brand')}
                actions={<>{state.environment && <Tag variant="neutral">{state.environment.key}</Tag>}<ProfileMenu /></>}
              />
            )}
            {main}
            {layout === 'narrow' && <aside ref={setSlot} className="app-bottom-slot" aria-label={tShell('bottomActions')} />}
          </div>
          {layout === 'narrow' && (
            <Drawer
              open={drawer}
              onClose={closeDrawer}
              side="left"
              title={sections ? t('settingsHeading') : <Brand label={t('brand')} large onNavigate={closeDrawer} />}
              closeLabel={t('closeMenu')}
              className="app-drawer"
            >
              {!sections && <Switcher />}
              <nav aria-label={sections ? t('navSettings') : t('navProduct')} className="app-drawer-nav">
                {sections && <SidebarItem autoFocus touch label={tShell('back')} icon={<ArrowLeft size={20} aria-hidden="true" />} onClick={closeDrawer} />}
                <NavGroup layout="drawer" sections={sections} openSections={() => { setSections(true); }} onNavigate={closeDrawer} />
              </nav>
              {!sections && (
                <div className="app-side-bottom">
                  <OnCall />
                  <ProfileLink touch onNavigate={closeDrawer} />
                  <PreferenceButtons />
                </div>
              )}
            </Drawer>
          )}
        </div>
        <Palette open={palette} onClose={() => { setPalette(false); }} />
        {/* M13: notifications, the tab counter and icon; T-559: the incident card. A failure there costs them, never the panel. */}
        <Boundary fallback={null} resetKey={scopeKey}>
          <Suspense fallback={null}><ShellLive /></Suspense>
        </Boundary>
        {/* T-483: the live favicon (ok / incident / offline) and "(N)" of the open incidents in the tab title. */}
        <Boundary fallback={null} resetKey={scopeKey}>
          <StatusFavicon />
        </Boundary>
      </ShellSlotContext>
    </PaletteContext>
  );
}

/** Layout of public screens (sign-in, invitations): no sidebar. */
export function BareLayout() {
  return (
    <main id={MAIN_ID} tabIndex={-1} className="app-bare">
      <Outlet />
    </main>
  );
}

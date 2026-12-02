import { Banner } from '@dozor/ui/banner';
import { Button, IconButton } from '@dozor/ui/button';
import { Drawer } from '@dozor/ui/drawer';
import { IconRail, Sidebar, TopBar } from '@dozor/ui/shell';
import { Tag } from '@dozor/ui/tag';
import { Eye } from '@phosphor-icons/react/dist/ssr/Eye';
import { List } from '@phosphor-icons/react/dist/ssr/List';
import { Warning } from '@phosphor-icons/react/dist/ssr/Warning';
import { Outlet, useRouter } from '@tanstack/react-router';
import { Fragment, createContext, useContext, useEffect, useMemo, useRef, useState } from 'react';
import { appMessages } from '../i18n/app-messages';
import { reportError } from '../report';
import { ErrorPage, PendingPage } from '../router/pages';
import { usePageTitle } from '../router/title';
import { useServices, useSessionState } from '../services';
import { ShellSlotContext, useLayout, type Layout } from './layout';
import { NavItem, useLinkClick, useNavModel } from './nav';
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

/** How long a switch may take before it counts as failed (a page chunk that never arrives). */
const GATE_TIMEOUT_MS = 10_000;

const PaletteContext = createContext<{ readonly open: () => void }>({ open: () => undefined });

/** For a page header's "Search ⌘K" button. */
export function useOpenPalette(): () => void {
  return useContext(PaletteContext).open;
}

function Brand({ label, onNavigate, large = false }: { label: string; onNavigate?: () => void; large?: boolean }) {
  const click = useLinkClick(onNavigate);
  return (
    <a href="/" className={large ? 'app-brand app-brand-large' : 'app-brand'} onClick={click('/')}>
      <span className="app-brand-mark"><Eye size={15} weight="fill" aria-hidden="true" /></span>
      <span className="app-brand-name">{label}</span>
    </a>
  );
}

function NavGroup({ layout, onNavigate }: { layout: Layout | 'drawer'; onNavigate?: () => void }) {
  const model = useNavModel();
  const t = appMessages.useT();
  const entries = model.settingsMode ? model.settings : model.product;
  const variant = layout === 'rail' ? 'rail' : layout === 'drawer' ? 'drawer' : 'sidebar';
  const items = entries.map((entry) => (
    <NavItem key={entry.id} entry={entry} active={model.active?.id === entry.id} variant={variant} {...(onNavigate ? { onNavigate } : {})} />
  ));
  if (layout === 'rail') return <>{items}</>;
  return (
    <div className="app-nav-group" role="group" aria-label={model.settingsMode ? t('navSettings') : t('navProduct')}>
      {items}
    </div>
  );
}

function WideSidebar() {
  const t = appMessages.useT();
  const model = useNavModel();
  return (
    <Sidebar label={model.settingsMode ? t('navSettings') : t('navProduct')} className={model.settingsMode ? 'app-sidebar app-sidebar-settings' : 'app-sidebar'}>
      <Brand label={model.settingsMode ? t('settingsHeading') : t('brand')} />
      {!model.settingsMode && <Switcher />}
      <NavGroup layout="wide" />
      <div className="app-side-bottom">
        {!model.settingsMode && <OnCall />}
        <PreferenceButtons />
      </div>
    </Sidebar>
  );
}

function RailBar() {
  const t = appMessages.useT();
  const click = useLinkClick();
  return (
    <IconRail label={t('navRail')} className="app-rail">
      <a href="/" className="app-rail-mark" aria-label={t('brand')} onClick={click('/')}><Eye size={18} weight="fill" aria-hidden="true" /></a>
      <NavGroup layout="rail" />
      <div className="app-rail-bottom"><ProfileMenu /></div>
    </IconRail>
  );
}

export function Shell() {
  const t = appMessages.useT();
  const state = useSessionState();
  const { registry } = useServices();
  const layout = useLayout();
  const router = useRouter();
  const title = usePageTitle();
  const [drawer, setDrawer] = useState(false);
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
  const [gateError, setGateError] = useState<unknown>(null);
  const [attempt, setAttempt] = useState(0);
  const partsRef = useRef(parts);
  partsRef.current = parts;
  const authenticated = auth !== null;
  useEffect(() => {
    // Signed out or reloading: this is not a switch of scope, and the router is busy sending the user to sign-in with a return address.
    if (!authenticated || ready.key === scopeKey) return undefined;
    let cancelled = false;
    const now = partsRef.current;
    // Another person or company: back to the start (nothing of the old one is meaningful). Another environment: out of an entity page
    // (an id belongs to one environment) to the section it is in. Only a role or scope change: stay, the guards decide.
    const target = ready.parts.user !== now.user || ready.parts.company !== now.company ? '/' : ready.parts.env !== now.env ? (modelRef.current.active?.to ?? '/') : null;
    const work = (async () => {
      if (target !== null) await router.navigate({ to: target });
      await router.invalidate();
    })();
    const timeout = new Promise<never>((_resolve, reject) => {
      const timer = setTimeout(() => { reject(new Error('the page did not settle after the switch')); }, GATE_TIMEOUT_MS);
      void work.finally(() => { clearTimeout(timer); }).catch(() => undefined);
    });
    Promise.race([work, timeout]).then(
      () => {
        if (cancelled) return;
        setGateError(null);
        setReady({ key: scopeKey, parts: now });
      },
      (error: unknown) => {
        // NOT opened on the old page: the user sees a failure with a retry, never the old company's page under the new header.
        reportError(error);
        if (!cancelled) setGateError(error);
      },
    );
    return () => { cancelled = true; };
  }, [router, ready, scopeKey, authenticated, attempt]);
  // A choice made inside the drawer ends with the drawer closed (the page behind it is being replaced).
  useEffect(() => {
    setDrawer(false);
  }, [scopeKey]);
  useEffect(() => {
    if (layout !== 'narrow') setDrawer(false);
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
      {failed > 0 && (
        <Banner
          tone="notice"
          icon={<Warning size={18} />}
          title={t('brokenFeatures', { count: failed })}
          action={<Button variant="secondary" onClick={() => { window.location.reload(); }}>{t('reload')}</Button>}
        />
      )}
      {gateError !== null ? (
        <ErrorPage error={gateError} reset={() => { setGateError(null); setAttempt((n) => n + 1); }} />
      ) : ready.key === scopeKey ? (
        <Fragment key={ready.key}>
          <Outlet />
        </Fragment>
      ) : (
        <PendingPage />
      )}
    </main>
  );

  return (
    <PaletteContext value={paletteApi}>
      <ShellSlotContext value={slotValue}>
        <div className={`app-shell app-shell-${layout}`}>
          {layout === 'wide' && <WideSidebar />}
          {layout === 'rail' && <RailBar />}
          <div className="app-column">
            {layout === 'narrow' && (
              <TopBar
                leading={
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
            {layout === 'narrow' && <div ref={setSlot} className="app-bottom-slot" />}
          </div>
          {layout === 'narrow' && (
            <Drawer
              open={drawer}
              onClose={() => { setDrawer(false); }}
              side="left"
              title={<Brand label={t('brand')} large onNavigate={() => { setDrawer(false); }} />}
              closeLabel={t('closeMenu')}
              className="app-drawer"
            >
              <Switcher />
              <nav aria-label={model.settingsMode ? t('navSettings') : t('navProduct')} className="app-drawer-nav">
                <NavGroup layout="drawer" onNavigate={() => { setDrawer(false); }} />
              </nav>
              <div className="app-side-bottom">
                <OnCall />
                <PreferenceButtons />
              </div>
            </Drawer>
          )}
        </div>
        <Palette open={palette} onClose={() => { setPalette(false); }} />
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

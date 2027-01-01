import { Avatar } from '@dozor/ui/avatar';
import { IconRailItem, SidebarItem } from '@dozor/ui/shell';
import { GearSix } from '@phosphor-icons/react/dist/ssr/GearSix';
import { useNavigate, useRouterState } from '@tanstack/react-router';
import { useMemo, type MouseEvent } from 'react';
import { Boundary } from '../Boundary';
import { appMessages } from '../i18n/app-messages';
import { useRefT } from '../i18n/useRefT';
import { APP_NAMESPACE, type FeatureRegistry, type RegisteredNav } from '../features/registry';
import { canAccess } from '../session/access';
import type { SessionState } from '../session/store';
import { useRegistry, useSessionState } from '../services';
import { shellMessages } from './shell-messages';

// Z4 defines the order inside each group. Append any unclassified settings
// to Company so a new feature remains reachable.
const groups = {
  checksGroup: ['checks.all.nav', 'alerting.rules.nav', 'alerting.notifications.nav'],
  teamGroup: ['team.members', 'team.tokens', 'secrets.nav', 'audit.nav', 'team.nav'],
  companyGroup: ['company.nav', 'alerting.integrations.nav'],
};

export function settingsGroups(entries: readonly RegisteredNav[]) {
  const remaining = new Map(entries.map((entry) => [entry.id, entry]));
  const order = ['checksGroup', 'teamGroup', 'companyGroup'] as const;
  return order.map((label) => {
    const items: RegisteredNav[] = [];
    for (const id of groups[label]) {
      const entry = remaining.get(id);
      if (entry) items.push(entry);
      remaining.delete(id);
    }
    if (label === 'companyGroup') items.push(...remaining.values());
    return { label, entries: items };
  }).filter((group) => group.entries.length > 0);
}

export interface NavModel {
  readonly product: readonly RegisteredNav[];
  readonly settings: readonly RegisteredNav[];
  readonly active: RegisteredNav | null;
  /** The current page belongs to the settings group: the sidebar shows the settings menu (G1-G4 of the mockups). */
  readonly settingsMode: boolean;
}

/**
 * Longest `to` that is the path itself or a parent of it; `/` only matches `/`. On an equal `to` the settings entry wins: the page is
 * then a settings page, and the sidebar must switch to the settings menu (G1-G4).
 */
export function activeEntry(entries: readonly RegisteredNav[], pathname: string): RegisteredNav | null {
  let best: RegisteredNav | null = null;
  for (const e of entries) {
    const hit = e.to === '/' ? pathname === '/' : pathname === e.to || pathname.startsWith(`${e.to}/`);
    if (!hit) continue;
    const better = best === null || e.to.length > best.to.length || (e.to.length === best.to.length && e.section === 'settings' && best.section !== 'settings');
    if (better) best = e;
  }
  return best;
}

/** Id of the last entry of the app menu, "Настройки", which the shell adds itself (README "Оболочки экранов"). */
export const SETTINGS_ENTRY_ID = 'app.settings';

/**
 * The app menu ends with "Настройки" (README: Обзор, Сервисы, Инциденты, Дежурства, Статус-страницы, Окружения, Агенты, Настройки). No
 * feature owns the settings group, so the shell adds the entry: it opens the FIRST settings page this member may open (G1 "Все проверки"
 * for everybody today) and is not shown when there is none. Its path equals that settings entry's, so on that page the settings entry
 * wins (`activeEntry`) and the sidebar switches to the settings menu.
 */
function settingsEntry(first: RegisteredNav): RegisteredNav {
  return { id: SETTINGS_ENTRY_ID, featureId: APP_NAMESPACE, section: 'product', label: appMessages.ref('navSettings'), icon: GearSix, to: first.to, order: Number.MAX_SAFE_INTEGER };
}

/**
 * Screens that have no menu entry of their own (T-344: the handoff menu has none for them) and the section they belong to: the entry
 * marked while they are open. The feature contract has no "parent" field, so the shell keeps the list, by the mockups:
 * I2 analytics is drawn under "Инциденты"; R2 escalation policies are a tab of "Дежурства" (R1: «Расписания · Политики эскалации»);
 * N5 templates belong to the notifications they format; K2 dependencies and N1 SLO are about services; X4 maintenance windows are drawn
 * over the status page. A missing or forbidden parent entry marks nothing. Other pages under `/settings/` without an entry (A3-A6
 * security and sessions, Q3 import) keep the settings menu with nothing marked. X1 the profile has no section (the mockup marks none).
 */
export const SECTION_OF: Readonly<Record<string, string>> = {
  '/analytics': 'incidents.nav',
  '/settings/escalation': 'oncall.nav',
  '/settings/templates': 'alerting.notifications.nav',
  '/dependencies': 'services.nav',
  '/slo': 'services.nav',
  '/maintenance': 'status.nav',
};

const SETTINGS_PREFIX = '/settings/';

function under(pathname: string, path: string): boolean {
  return pathname === path || pathname.startsWith(`${path}/`);
}

/** The menu for one member on one page: only entries whose route this member may open, in the registry's order. */
export function buildNavModel(registry: Pick<FeatureRegistry, 'navigation' | 'routes'>, state: SessionState, pathname: string): NavModel {
  const allowed = registry.navigation.filter((n) => {
    const route = registry.routes.find((r) => r.path === n.to);
    return route !== undefined && canAccess(route.access, state);
  });
  const settings = allowed.filter((n) => n.section === 'settings');
  let active = activeEntry(allowed, pathname);
  if (active === null) {
    const parentPath = Object.keys(SECTION_OF).find((p) => under(pathname, p));
    const parentId = parentPath === undefined ? undefined : SECTION_OF[parentPath];
    active = allowed.find((n) => n.id === parentId) ?? null;
  }
  const settingsMode = active !== null ? active.section === 'settings' : pathname.startsWith(SETTINGS_PREFIX) && settings.length > 0;
  const firstSettings = settings[0];
  return {
    product: [...allowed.filter((n) => n.section === 'product'), ...(firstSettings === undefined ? [] : [settingsEntry(firstSettings)])],
    settings,
    active,
    settingsMode,
  };
}

/**
 * Where an environment switch leaves the member. A page with a static address (a list, a settings page, the analytics) is about the
 * environment as a whole: it stays, and only its data is read again (null: no navigation). A page of one entity (a path with a
 * parameter: one incident, one service) belongs to the old environment: back to its section, or to the start.
 */
export function envSwitchTarget(registry: Pick<FeatureRegistry, 'routes'>, pathname: string, active: RegisteredNav | null): string | null {
  if (registry.routes.some((r) => r.path === pathname)) return null;
  return active?.to ?? '/';
}

/** X1 of the mockups: the person's own profile. It is not a menu entry (the mockup shows it with no entry marked). */
export const PROFILE_PATH = '/profile';

/** Where the profile link of the sidebar and the avatar menu leads; null when no feature serves the profile or this member may not open it. */
export function profileTarget(registry: Pick<FeatureRegistry, 'routes'>, state: SessionState): string | null {
  const route = registry.routes.find((r) => r.path === PROFILE_PATH);
  return route !== undefined && canAccess(route.access, state) ? PROFILE_PATH : null;
}

export function useProfileTarget(): string | null {
  const registry = useRegistry();
  const state = useSessionState();
  return useMemo(() => profileTarget(registry, state), [registry, state]);
}

/** "Мой профиль" at the bottom of the sidebar and of the drawer (X1: the avatar of the person and the words, marked on the profile page). */
export function ProfileLink({ touch = false, onNavigate }: { touch?: boolean; onNavigate?: () => void }) {
  const tShell = shellMessages.useT();
  const target = useProfileTarget();
  const state = useSessionState();
  const pathname = useRouterState({ select: (s) => s.location.pathname });
  const click = useLinkClick(onNavigate);
  if (target === null || state.status !== 'authenticated') return null;
  const name = state.snapshot.user.name ?? state.snapshot.user.email;
  return (
    <SidebarItem
      className="app-profile-link"
      icon={<Avatar name={name} size="sm" decorative />}
      label={tShell('myProfile')}
      href={target}
      active={pathname === target}
      touch={touch}
      onClick={click(target)}
    />
  );
}

export function useNavModel(): NavModel {
  const registry = useRegistry();
  const state = useSessionState();
  const pathname = useRouterState({ select: (s) => s.location.pathname });
  return useMemo(() => buildNavModel(registry, state, pathname), [registry, state, pathname]);
}

/** A click that the router should handle; modified clicks keep the browser's "open in a new tab". */
export function useLinkClick(onDone?: () => void): (to: string) => (e: MouseEvent<HTMLElement>) => void {
  const navigate = useNavigate();
  return (to) => (e) => {
    if (e.defaultPrevented || e.button !== 0 || e.metaKey || e.ctrlKey || e.shiftKey || e.altKey) return;
    e.preventDefault();
    void navigate({ to });
    onDone?.();
  };
}

export interface NavItemProps {
  entry: RegisteredNav;
  active: boolean;
  variant: 'sidebar' | 'rail' | 'drawer';
  onNavigate?: () => void;
}

/**
 * A feature's badge hook, icon or label throwing costs that one entry its icon and badge, never the whole shell. The fallback is
 * TEXT ONLY (the same icon would throw again), and a new page gives the entry another chance (a badge that failed once is not
 * off for the life of the sidebar).
 */
export function NavItem(props: NavItemProps) {
  const pathname = useRouterState({ select: (s) => s.location.pathname });
  return (
    <Boundary resetKey={pathname} fallback={<NavItemText {...props} />}>
      <NavItemView {...props} />
    </Boundary>
  );
}

function NavItemText({ entry, active, variant, onNavigate }: NavItemProps) {
  const refT = useRefT();
  const click = useLinkClick(onNavigate);
  let label: string;
  try {
    label = refT(entry.label);
  } catch {
    label = entry.label.key;
  }
  if (variant === 'rail') {
    return <IconRailItem icon={<span aria-hidden="true">{Array.from(label)[0] ?? '?'}</span>} label={label} href={entry.to} active={active} onClick={click(entry.to)} />;
  }
  return <SidebarItem label={label} href={entry.to} active={active} touch={variant === 'drawer'} onClick={click(entry.to)} />;
}

function NavItemView({ entry, active, variant, onNavigate }: NavItemProps) {
  const refT = useRefT();
  const t = appMessages.useT();
  const click = useLinkClick(onNavigate);
  const raw = entry.useBadge?.();
  const { count, capped } = typeof raw === 'object' && raw !== null ? raw : { count: raw, capped: false };
  const hasBadge = count !== undefined && Number.isFinite(count) && count > 0;
  const label = refT(entry.label);
  if (variant === 'rail') {
    return (
      <IconRailItem
        icon={<entry.icon size={20} aria-hidden="true" />}
        label={label}
        href={entry.to}
        active={active}
        onClick={click(entry.to)}
        {...(hasBadge ? { badgeLabel: capped ? t('badgeNewCapped', { count }) : t('badgeNew', { count }) } : {})}
      />
    );
  }
  const size = variant === 'drawer' ? 20 : 17;
  return (
    <SidebarItem
      icon={<entry.icon size={size} aria-hidden="true" />}
      label={label}
      href={entry.to}
      active={active}
      touch={variant === 'drawer'}
      onClick={click(entry.to)}
      {...(hasBadge ? { badge: capped ? `${count}+` : count, ...(capped ? { badgeLabel: t('badgeNewCapped', { count }) } : {}) } : {})}
    />
  );
}

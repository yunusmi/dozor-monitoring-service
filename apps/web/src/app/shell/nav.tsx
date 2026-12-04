import { IconRailItem, SidebarItem } from '@dozor/ui/shell';
import { useNavigate, useRouterState } from '@tanstack/react-router';
import { useMemo, type MouseEvent } from 'react';
import { Boundary } from '../Boundary';
import { appMessages } from '../i18n/app-messages';
import { useRefT } from '../i18n/useRefT';
import type { RegisteredNav } from '../features/registry';
import { canAccess } from '../session/access';
import { useRegistry, useSessionState } from '../services';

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

export function useNavModel(): NavModel {
  const registry = useRegistry();
  const state = useSessionState();
  const pathname = useRouterState({ select: (s) => s.location.pathname });
  return useMemo(() => {
    const allowed = registry.navigation.filter((n) => {
      const route = registry.routes.find((r) => r.path === n.to);
      return route !== undefined && canAccess(route.access, state);
    });
    const active = activeEntry(allowed, pathname);
    return {
      product: allowed.filter((n) => n.section === 'product'),
      settings: allowed.filter((n) => n.section === 'settings'),
      active,
      settingsMode: active?.section === 'settings',
    };
  }, [registry, state, pathname]);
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

// Contract of a web feature. A feature is a directory `src/features/<id>/` with a `feature.ts` that default-exports defineFeature({...}).
// The app finds it by `import.meta.glob('../features/*/feature.ts')`: there is no shared registry file to edit, so parallel agents
// only ever add directories.
//
// feature.ts must stay LIGHT: it is loaded at start. Screens are lazy (`component: () => import('./IncidentsPage')`), so their
// code is split into chunks that are fetched on first visit.
import type { ComponentType, ReactNode } from 'react';
import type { Role } from '../session/types';
import type { MessageBundle, MessageRef } from '../i18n/messages';

export type { MessageRef };

/**
 * Who may open a route. There is NO default: a route without `access` is rejected (deny by default).
 * `public`: no session needed (sign-in, invite, recovery); `signed-in`: any signed-in user, also one without a company yet (create a company,
 * profile); `role`: a signed-in member with at least `minRole` in the CURRENT company.
 * The role comes from the server (session bootstrap); the client check only hides and routes, the API enforces it again.
 */
export type RouteAccess =
  | { readonly kind: 'public' }
  | { readonly kind: 'signed-in' }
  | {
      readonly kind: 'role';
      readonly minRole: Role;
      /** Only members without an environment restriction (env_scope null) may open it: environments, SLO, policies, schedules, status pages (Q-39, Q-51). */
      readonly unrestrictedScope?: boolean;
    };

export interface FeatureRoute {
  /** Unique across all features, e.g. `incidents.list`. */
  readonly id: string;
  /** Absolute path: `/incidents`, `/incidents/$incidentId`. Lower-case static segments; unique across features. */
  readonly path: string;
  readonly access: RouteAccess;
  /** Page title (document.title and the focus announcement after navigation). */
  readonly title: MessageRef;
  /** Lazy screen. */
  readonly component: () => Promise<{ readonly default: ComponentType }>;
  /** `bare`: no sidebar (sign-in pages). Default: `bare` for public routes, `shell` otherwise. */
  readonly layout?: 'shell' | 'bare';
}

export type NavSection = 'product' | 'settings';

export interface NavIconProps {
  readonly size?: number;
  readonly 'aria-hidden'?: boolean | 'true' | 'false';
}

/** A count that is only a lower bound: the list was cut at `count`. The shell shows `count+`. */
export interface CappedCount {
  readonly count: number;
  readonly capped: boolean;
}

export interface NavEntry {
  /** Unique across all features. */
  readonly id: string;
  readonly section: NavSection;
  readonly label: MessageRef;
  /** A Phosphor icon (deep import from `@phosphor-icons/react/dist/ssr/<Icon>`). */
  readonly icon: ComponentType<NavIconProps>;
  /** Path of one of THIS feature's static routes; the entry is shown only to those who may open that route. */
  readonly to: string;
  /** Sorting inside the section (ascending); ties by id. */
  readonly order: number;
  /**
   * Counter next to the label and the dot on the icon rail (new incidents). A hook with no arguments, called once per render of the entry.
   * A plain number is exact; `{ count, capped: true }` says "at least this many" and is shown as `count+` (T-057: above 400 open incidents).
   */
  readonly useBadge?: () => number | CappedCount | undefined;
  /**
   * T-483: this badge counts the OPEN incidents, so the shell's live favicon (ok / incident) and the "(N)" of the tab title follow it.
   * Needs `useBadge`; the first such entry is used.
   */
  readonly openIncidents?: boolean;
}

export type CommandAction = { readonly kind: 'navigate'; readonly to: string } | { readonly kind: 'run'; readonly run: () => void };

/** An entry of the search palette (Ctrl/Cmd+K). */
export interface FeatureCommand {
  /** Unique across all features. */
  readonly id: string;
  readonly label: MessageRef;
  /** Extra words the palette matches (a message whose text is a space separated list). */
  readonly keywords?: MessageRef;
  readonly action: CommandAction;
  /** Hidden for roles below this one. Required for `run` commands (deny by default); `navigate` commands inherit the route's access. */
  readonly minRole?: Role;
  /** Hidden from members with a limited environment scope. */
  readonly unrestrictedScope?: boolean;
}

/** One row of the entity results the palette shows under its commands (X6). */
export interface PaletteSearchItem {
  /** Unique inside one report. */
  readonly id: string;
  /** Name of the group the row belongs to ("Сервисы"); consecutive rows of one group share a heading. */
  readonly group: string;
  readonly label: string;
  /** Second, quiet column. */
  readonly hint: string | null;
  /** A decorative icon (the row is named by its label). */
  readonly icon?: ReactNode;
  readonly run: () => void;
}

export interface PaletteSearchReport {
  readonly items: readonly PaletteSearchItem[];
  /** The rows answer exactly the query that was given (not the previous one, no request in flight). While false, a row does nothing when chosen. */
  readonly settled: boolean;
  /** The trimmed query the rows were asked for; the palette compares it with the field, so rows of an older query never count as settled. */
  readonly answers: string;
  readonly failed: boolean;
}

export interface PaletteSearchProps {
  /** What the person typed (not trimmed). */
  readonly query: string;
  /** Called whenever the report changes. */
  readonly onReport: (report: PaletteSearchReport) => void;
}

export interface FeatureModule {
  /** Equals the directory name. */
  readonly id: string;
  /** Messages (ru and en) of this feature. Namespaces are unique across features. */
  readonly i18n: readonly MessageBundle[];
  readonly routes?: readonly FeatureRoute[];
  readonly navigation?: readonly NavEntry[];
  readonly commands?: readonly FeatureCommand[];
  /**
   * A headless component the palette mounts (lazily, only while it is open) to add entity results to its list. It renders nothing: it
   * reports through `onReport`. The palette keeps the field, the keyboard and the stale-row rule; the feature owns the data.
   */
  readonly paletteSearch?: () => Promise<{ readonly default: ComponentType<PaletteSearchProps> }>;
}

export function defineFeature(feature: FeatureModule): FeatureModule {
  return feature;
}

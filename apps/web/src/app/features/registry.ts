import { reportError } from '../report';
import { ROLES } from '../session/types';
import { validateBundle, type MessageBundle, type MessageRef } from '../i18n/messages';
import type { FeatureCommand, FeatureModule, FeatureRoute, NavEntry } from './contract';

export const APP_NAMESPACE = 'app';

export interface FeatureFailure {
  readonly featureId: string;
  readonly problems: readonly string[];
  /** The original error when the module failed to load. */
  readonly cause?: unknown;
}

export class FeatureRegistryError extends Error {
  constructor(readonly failures: readonly FeatureFailure[]) {
    super(`broken web features:\n${failures.map((f) => `- ${f.featureId}: ${f.problems.join('; ')}`).join('\n')}`);
    this.name = 'FeatureRegistryError';
  }
}

export interface RegisteredRoute extends FeatureRoute {
  readonly featureId: string;
  readonly layout: 'shell' | 'bare';
}
export interface RegisteredNav extends NavEntry {
  readonly featureId: string;
}
export interface RegisteredCommand extends FeatureCommand {
  readonly featureId: string;
}

export interface RegisteredPaletteSearch {
  readonly featureId: string;
  readonly load: NonNullable<FeatureModule['paletteSearch']>;
}

export interface FeatureRegistry {
  readonly features: readonly FeatureModule[];
  readonly routes: readonly RegisteredRoute[];
  readonly navigation: readonly RegisteredNav[];
  readonly commands: readonly RegisteredCommand[];
  readonly paletteSearch: readonly RegisteredPaletteSearch[];
  /** namespace -> messages, including the app's own. */
  readonly bundles: ReadonlyMap<string, MessageBundle>;
  /** Features that were left out (lenient mode only; strict mode throws). */
  readonly failures: readonly FeatureFailure[];
  /** Optional (demo) features that were left out because a real feature already owns their id, namespace, path or entry: not failures. */
  readonly skipped: readonly FeatureFailure[];
}

const PATH = /^\/$|^(\/(\$[A-Za-z][A-Za-z0-9]*|[a-z0-9]+(-[a-z0-9]+)*))+$/;
const STATIC_PATH = /^\/$|^(\/[a-z0-9]+(-[a-z0-9]+)*)+$/;
const FEATURE_ID = /^[a-z][a-z0-9-]*$/;

/** `/incidents/$id` and `/incidents/$incidentId` are the same route for the router. */
export function pathShape(path: string): string {
  return path.replace(/\$[A-Za-z][A-Za-z0-9]*/g, '$');
}

function isRecord(v: unknown): v is Record<string, unknown> {
  return typeof v === 'object' && v !== null && !Array.isArray(v);
}

function isBundle(v: unknown): v is MessageBundle {
  return isRecord(v) && typeof v['ns'] === 'string' && isRecord(v['ru']) && isRecord(v['en']);
}

/** The shape was checked field by field in validateFeature; this tells the type system what that check established. */
function isFeature(v: unknown): v is FeatureModule {
  return isRecord(v) && typeof v['id'] === 'string' && Array.isArray(v['i18n']) && v['i18n'].every(isBundle);
}

function isRef(v: unknown): v is MessageRef {
  return isRecord(v) && typeof v['ns'] === 'string' && typeof v['key'] === 'string';
}

function isRole(v: unknown): boolean {
  return (ROLES as readonly unknown[]).includes(v);
}

function refProblem(what: string, ref: unknown, own: ReadonlyMap<string, MessageBundle>): string | null {
  if (!isRef(ref)) return `${what}: not a message reference (use messages.ref('key'))`;
  const bundle = own.get(ref.ns);
  if (bundle === undefined) return `${what}: namespace "${ref.ns}" is not one of this feature's (or "${APP_NAMESPACE}")`;
  for (const locale of ['ru', 'en'] as const) {
    if (!(ref.key in bundle[locale])) return `${what}: ${locale}:${ref.ns}.${ref.key} does not exist`;
  }
  return null;
}

/** Local checks of one module: shape, messages, routes, navigation, commands (everything that needs no other feature). */
export function validateFeature(dir: string, raw: unknown, appBundle: MessageBundle): { feature: FeatureModule | null; problems: string[] } {
  const problems: string[] = [];
  if (!FEATURE_ID.test(dir)) problems.push(`directory name "${dir}" must be kebab-case`);
  if (!isRecord(raw) || !isRecord(raw['default'])) {
    return { feature: null, problems: [...problems, 'feature.ts must `export default defineFeature({...})`'] };
  }
  // A module namespace object: the default export is the feature.
  const f = raw['default'];
  if (f['id'] !== dir) problems.push(`id "${String(f['id'])}" must equal the directory name "${dir}"`);
  const prefix = `${dir}.`;

  const bundles = new Map<string, MessageBundle>([[APP_NAMESPACE, appBundle]]);
  const i18n = f['i18n'];
  if (!Array.isArray(i18n) || i18n.length === 0) {
    problems.push('i18n: at least one message bundle (ru and en) is required');
  } else {
    for (const b of i18n) {
      if (!isRecord(b) || typeof b['ns'] !== 'string' || !isRecord(b['ru']) || !isRecord(b['en'])) {
        problems.push('i18n: a bundle must come from defineMessages(ns, {ru, en})');
        continue;
      }
      if (b['ns'] === APP_NAMESPACE) problems.push(`i18n: namespace "${APP_NAMESPACE}" is reserved`);
      if (bundles.has(b['ns'])) problems.push(`i18n: namespace "${b['ns']}" is declared twice`);
      if (!isBundle(b)) continue;
      const bundle = b;
      for (const p of validateBundle(bundle)) problems.push(`i18n ${bundle.ns}: ${p}`);
      bundles.set(bundle.ns, bundle);
    }
  }

  const idProblem = (what: string, id: unknown): void => {
    if (typeof id !== 'string' || !id.startsWith(prefix) || id.length === prefix.length) problems.push(`${what}: id "${String(id)}" must start with "${prefix}"`);
  };
  const list = (name: string): unknown[] => {
    const v = f[name];
    if (v === undefined) return [];
    if (!Array.isArray(v)) {
      problems.push(`${name} must be an array`);
      return [];
    }
    return v;
  };

  const routePaths = new Set<string>();
  const seenLocal = new Set<string>();
  for (const r of list('routes')) {
    if (!isRecord(r)) {
      problems.push('route: not an object');
      continue;
    }
    const where = `route ${String(r['id'])}`;
    idProblem(where, r['id']);
    if (typeof r['path'] !== 'string' || !PATH.test(r['path'])) problems.push(`${where}: path "${String(r['path'])}" is invalid (absolute, lower-case kebab segments, $param)`);
    else {
      routePaths.add(r['path']);
      const shape = pathShape(r['path']);
      if (seenLocal.has(`p:${shape}`)) problems.push(`${where}: duplicate path "${r['path']}" inside the feature`);
      seenLocal.add(`p:${shape}`);
    }
    if (seenLocal.has(`i:${String(r['id'])}`)) problems.push(`${where}: duplicate id inside the feature`);
    seenLocal.add(`i:${String(r['id'])}`);
    const access = r['access'];
    if (!isRecord(access)) problems.push(`${where}: access is required (public | signed-in | role)`);
    else if (access['kind'] === 'role') {
      if (!isRole(access['minRole'])) problems.push(`${where}: access.minRole must be one of ${ROLES.join(', ')}`);
    } else if (access['kind'] !== 'public' && access['kind'] !== 'signed-in') problems.push(`${where}: unknown access kind "${String(access['kind'])}"`);
    if (typeof r['component'] !== 'function') problems.push(`${where}: component must be a lazy loader () => import(...)`);
    if (r['layout'] !== undefined && r['layout'] !== 'shell' && r['layout'] !== 'bare') problems.push(`${where}: layout must be shell or bare`);
    // a public page inside the shell would need a session to show, and the sign-in page itself would redirect to itself
    if (isRecord(access) && access['kind'] === 'public' && r['layout'] === 'shell') problems.push(`${where}: a public route cannot use the shell layout`);
    if (isRecord(access) && access['kind'] === 'role' && access['unrestrictedScope'] !== undefined && typeof access['unrestrictedScope'] !== 'boolean') problems.push(`${where}: access.unrestrictedScope must be true or false`);
    // it would be accepted and silently ignored: a limited member would get the page
    if (isRecord(access) && access['kind'] !== 'role' && access['unrestrictedScope'] !== undefined) problems.push(`${where}: unrestrictedScope only means something on a "role" access`);
    const t = refProblem(`${where} title`, r['title'], bundles);
    if (t !== null) problems.push(t);
  }

  for (const n of list('navigation')) {
    if (!isRecord(n)) {
      problems.push('navigation: not an object');
      continue;
    }
    const where = `navigation ${String(n['id'])}`;
    idProblem(where, n['id']);
    if (seenLocal.has(`n:${String(n['id'])}`)) problems.push(`${where}: duplicate navigation id inside the feature`);
    seenLocal.add(`n:${String(n['id'])}`);
    if (n['section'] !== 'product' && n['section'] !== 'settings') problems.push(`${where}: section must be product or settings`);
    if (typeof n['icon'] !== 'function' && !(isRecord(n['icon']) && '$$typeof' in n['icon'])) problems.push(`${where}: icon must be a component`);
    if (typeof n['order'] !== 'number' || !Number.isFinite(n['order'])) problems.push(`${where}: order must be a finite number`);
    if (typeof n['to'] !== 'string' || !STATIC_PATH.test(n['to']) || !routePaths.has(n['to'])) problems.push(`${where}: "to" must be a static path of one of this feature's routes`);
    const l = refProblem(`${where} label`, n['label'], bundles);
    if (l !== null) problems.push(l);
    if (n['useBadge'] !== undefined && typeof n['useBadge'] !== 'function') problems.push(`${where}: useBadge must be a function`);
    if (n['openIncidents'] !== undefined && (n['openIncidents'] !== true || n['useBadge'] === undefined)) problems.push(`${where}: openIncidents is true or absent, and needs useBadge`);
  }

  for (const c of list('commands')) {
    if (!isRecord(c)) {
      problems.push('command: not an object');
      continue;
    }
    const where = `command ${String(c['id'])}`;
    idProblem(where, c['id']);
    if (seenLocal.has(`c:${String(c['id'])}`)) problems.push(`${where}: duplicate command id inside the feature`);
    seenLocal.add(`c:${String(c['id'])}`);
    if (c['unrestrictedScope'] !== undefined && typeof c['unrestrictedScope'] !== 'boolean') problems.push(`${where}: unrestrictedScope must be true or false`);
    const l = refProblem(`${where} label`, c['label'], bundles);
    if (l !== null) problems.push(l);
    if (c['keywords'] !== undefined) {
      const k = refProblem(`${where} keywords`, c['keywords'], bundles);
      if (k !== null) problems.push(k);
    }
    const action = c['action'];
    if (!isRecord(action)) problems.push(`${where}: action is required`);
    else if (action['kind'] === 'navigate') {
      if (typeof action['to'] !== 'string' || !STATIC_PATH.test(action['to'])) problems.push(`${where}: navigate.to must be a static path`);
    } else if (action['kind'] === 'run') {
      if (typeof action['run'] !== 'function') problems.push(`${where}: run must be a function`);
      if (!isRole(c['minRole'])) problems.push(`${where}: a "run" command needs minRole (deny by default)`);
    } else problems.push(`${where}: action.kind must be navigate or run`);
    if (c['minRole'] !== undefined && !isRole(c['minRole'])) problems.push(`${where}: minRole must be one of ${ROLES.join(', ')}`);
  }

  if (f['paletteSearch'] !== undefined && typeof f['paletteSearch'] !== 'function') problems.push('paletteSearch must be a lazy loader () => import(...)');

  return problems.length > 0 || !isFeature(f) ? { feature: null, problems } : { feature: f, problems };
}

export interface BuildOptions {
  /** true (dev, tests): any broken feature throws. false (production): it is left out and reported, the rest works. */
  strict: boolean;
  appBundle: MessageBundle;
}

export interface Candidate {
  /**
   * An optional feature (the demo pages of `vite --mode demo`) gives way to every real one: a conflict with another feature's id,
   * namespace, route path, navigation entry or command skips it quietly instead of failing the registry. Real features always win.
   */
  readonly optional?: boolean;
  readonly dir: string;
  /** The loaded module namespace, or the error of loading it. */
  readonly result: { readonly ok: true; readonly module: unknown } | { readonly ok: false; readonly error: unknown };
}

export function buildRegistry(candidates: readonly Candidate[], options: BuildOptions): FeatureRegistry {
  const failures: FeatureFailure[] = [];
  // real features first (by directory name), optional ones after them: a real feature is never the loser of a conflict
  const ordered = [...candidates].sort((a, b) => Number(a.optional === true) - Number(b.optional === true) || (a.dir < b.dir ? -1 : a.dir > b.dir ? 1 : 0));
  const skipped: FeatureFailure[] = [];

  const features: FeatureModule[] = [];
  const routes: RegisteredRoute[] = [];
  const navigation: RegisteredNav[] = [];
  const commands: RegisteredCommand[] = [];
  const paletteSearch: RegisteredPaletteSearch[] = [];
  const bundles = new Map<string, MessageBundle>([[APP_NAMESPACE, options.appBundle]]);
  const appProblems = validateBundle(options.appBundle);
  if (appProblems.length > 0) failures.push({ featureId: APP_NAMESPACE, problems: appProblems.map((p) => `i18n app: ${p}`) });

  const seen = { id: new Set<string>(), path: new Map<string, string>(), ns: new Set<string>(), cmd: new Set<string>(), nav: new Set<string>() };

  for (const c of ordered) {
    if (!c.result.ok) {
      const message = c.result.error instanceof Error ? c.result.error.message : String(c.result.error);
      failures.push({ featureId: c.dir, problems: [`feature.ts failed to load: ${message}`], cause: c.result.error });
      continue;
    }
    let validated: ReturnType<typeof validateFeature>;
    try {
      validated = validateFeature(c.dir, c.result.module, options.appBundle);
    } catch (error) {
      // A malformed feature (a getter that throws, an exotic value) is that feature's failure, never the whole panel's.
      failures.push({ featureId: c.dir, problems: [`the feature could not be checked: ${error instanceof Error ? error.message : String(error)}`], cause: error });
      continue;
    }
    const { feature, problems } = validated;
    if (feature === null) {
      failures.push({ featureId: c.dir, problems });
      continue;
    }
    // Conflicts with features accepted before (first by directory name wins, so the outcome does not depend on load order).
    const conflicts: string[] = [];
    if (seen.id.has(feature.id)) conflicts.push(`feature id "${feature.id}" is taken`);
    for (const b of feature.i18n) if (seen.ns.has(b.ns)) conflicts.push(`i18n namespace "${b.ns}" is taken`);
    for (const r of feature.routes ?? []) {
      const owner = seen.path.get(pathShape(r.path));
      if (owner !== undefined) conflicts.push(`route path "${r.path}" is already served by "${owner}"`);
    }
    for (const n of feature.navigation ?? []) if (seen.nav.has(n.id)) conflicts.push(`navigation id "${n.id}" is taken`);
    for (const cmd of feature.commands ?? []) if (seen.cmd.has(cmd.id)) conflicts.push(`command id "${cmd.id}" is taken`);
    if (conflicts.length > 0) {
      if (c.optional === true) skipped.push({ featureId: c.dir, problems: conflicts });
      else failures.push({ featureId: c.dir, problems: conflicts });
      continue;
    }
    seen.id.add(feature.id);
    features.push(feature);
    for (const b of feature.i18n) {
      seen.ns.add(b.ns);
      bundles.set(b.ns, b);
    }
    for (const r of feature.routes ?? []) {
      seen.path.set(pathShape(r.path), feature.id);
      routes.push({ ...r, featureId: feature.id, layout: r.layout ?? (r.access.kind === 'public' ? 'bare' : 'shell') });
    }
    for (const n of feature.navigation ?? []) {
      seen.nav.add(n.id);
      navigation.push({ ...n, featureId: feature.id });
    }
    if (feature.paletteSearch !== undefined) paletteSearch.push({ featureId: feature.id, load: feature.paletteSearch });
    for (const cmd of feature.commands ?? []) {
      seen.cmd.add(cmd.id);
      commands.push({ ...cmd, featureId: feature.id });
    }
  }

  // Navigation targets of commands may point to other features' routes: checked once all routes are known.
  const known = new Set(routes.map((r) => r.path));
  const goodCommands = commands.filter((cmd) => {
    if (cmd.action.kind !== 'navigate' || known.has(cmd.action.to)) return true;
    failures.push({ featureId: cmd.featureId, problems: [`command ${cmd.id}: no route serves "${cmd.action.to}"`] });
    return false;
  });

  if (failures.length > 0) {
    if (options.strict) throw new FeatureRegistryError(failures);
    for (const f of failures) reportError(f.cause ?? new FeatureRegistryError([f]));
  }

  navigation.sort((a, b) => a.order - b.order || (a.id < b.id ? -1 : 1));
  return { features, routes, navigation, commands: goodCommands, paletteSearch, bundles, failures, skipped };
}

export type ModuleLoaders = Readonly<Record<string, () => Promise<unknown>>>;

const FEATURE_PATH = /\/features\/([^/]+)\/feature\.ts$/;

/** Loads every `features/<dir>/feature.ts` (the value of import.meta.glob) and builds the registry; one failing import is isolated. */
/** One import that never settles (a stuck chunk request) must not leave the panel blank: after this long the feature counts as failed. */
export const DEFAULT_LOAD_TIMEOUT_MS = 10_000;

function withTimeout(load: () => Promise<unknown>, ms: number, dir: string): Promise<unknown> {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => { reject(new Error(`loading ${dir}/feature.ts took longer than ${ms} ms`)); }, ms);
    Promise.resolve()
      .then(load)
      .then(resolve, reject)
      .finally(() => { clearTimeout(timer); });
  });
}

export async function loadFeatures(loaders: ModuleLoaders, options: BuildOptions & { loadTimeoutMs?: number; optionalLoaders?: ModuleLoaders }): Promise<FeatureRegistry> {
  const entries = [...Object.entries(loaders), ...Object.entries(options.optionalLoaders ?? {})];
  const optionalFrom = Object.keys(loaders).length;
  const timeout = options.loadTimeoutMs ?? DEFAULT_LOAD_TIMEOUT_MS;
  const settled = await Promise.allSettled(entries.map(([path, load]) => withTimeout(load, timeout, FEATURE_PATH.exec(path)?.[1] ?? path)));
  const candidates: Candidate[] = entries.map(([path, ], i) => {
    const dir = FEATURE_PATH.exec(path)?.[1] ?? path;
    const s = settled[i];
    const optional = i >= optionalFrom ? { optional: true } : {};
    if (s === undefined) return { dir, ...optional, result: { ok: false, error: new Error('module was not loaded') } };
    if (s.status === 'rejected') {
      const reason: unknown = s.reason;
      return { dir, ...optional, result: { ok: false, error: reason } };
    }
    return { dir, ...optional, result: { ok: true, module: s.value } };
  });
  return buildRegistry(candidates, options);
}

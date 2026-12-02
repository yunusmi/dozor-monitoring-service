// Channel selection. Three independent sources (routes matrix, policy step targets, personal rules) and an explicit
// strategy to combine them: which of them wins is the open question Q-21, so the strategy has no default.
// Rows come from the database and may be broken: nothing throws, a bad row is left out and reported, the rest is routed.

export type NotifyEvent = 'warning' | 'critical' | 'escalation' | 'recovery' | 'digest';
export type ChannelType = 'telegram' | 'email' | 'webhook' | 'push';

export const NOTIFY_EVENTS: readonly NotifyEvent[] = ['warning', 'critical', 'escalation', 'recovery', 'digest'];
const CHANNEL_TYPES: readonly unknown[] = ['telegram', 'email', 'webhook', 'push'];

export interface Channel {
  readonly id: string;
  readonly type: ChannelType;
  readonly enabled: boolean;
}

export interface RouteRow {
  readonly event: NotifyEvent;
  readonly channelId: string;
}

/** A channel chosen by some source. channelId is absent for personal rules (they name a type, not an org channel). */
export interface ChannelRef {
  readonly type: ChannelType;
  readonly channelId?: string;
}

export type RoutingProblem =
  /** Rows with the same id that differ in type or enabled: the channel is left out, nobody knows which row is right. */
  | { readonly code: 'channel.conflicting'; readonly channelId: string }
  | { readonly code: 'channel.malformed'; readonly channelId: string | null }
  /** A row of the matrix or a target of the policy step that cannot be read. */
  | { readonly code: 'route.malformed' }
  | { readonly code: 'routing.unknown_event' }
  /** The stored strategy is broken: the widest one (union) was used, so that an alert is not lost. */
  | { readonly code: 'routing.unknown_strategy' }
  | { readonly code: 'routing.unknown_source' };

export interface MatrixResult {
  readonly channels: readonly ChannelRef[];
  /** Routes that point to a disabled channel. */
  readonly disabledChannelIds: readonly string[];
  /** Routes that point to a channel that does not exist (stale row). */
  readonly unknownChannelIds: readonly string[];
  readonly problems: readonly RoutingProblem[];
}

interface ChannelIndex {
  /** null: a row with this id exists but cannot be used. */
  readonly byId: ReadonlyMap<string, Channel | null>;
  readonly problems: RoutingProblem[];
}

type Raw<T> = { readonly [K in keyof T]?: unknown } | null | undefined;

/** The rows, or nothing when the value is not a list. */
function listOf<T>(v: readonly T[] | null | undefined): readonly T[] {
  const isRows = (x: unknown): x is readonly T[] => Array.isArray(x);
  return isRows(v) ? v : [];
}

function indexChannels(channels: readonly Channel[]): ChannelIndex {
  const rows = new Map<string, { readonly channel: Channel | null; readonly signature: string; conflict: boolean }>();
  const problems: RoutingProblem[] = [];
  for (const c of listOf(channels)) {
    const raw: Raw<Channel> = c;
    const id = raw?.id;
    if (typeof id !== 'string' || id === '') {
      if (!problems.length) problems.push({ code: 'channel.malformed', channelId: null });
      continue;
    }
    const readable = CHANNEL_TYPES.includes(raw?.type) && typeof raw?.enabled === 'boolean';
    const signature = readable ? `${String(raw?.type)}:${String(raw?.enabled)}` : 'malformed';
    const seen = rows.get(id);
    if (!seen) rows.set(id, { channel: readable ? c : null, signature, conflict: false });
    else if (seen.signature !== signature) seen.conflict = true;
  }
  const byId = new Map<string, Channel | null>();
  for (const [id, row] of rows) {
    if (row.conflict) problems.push({ code: 'channel.conflicting', channelId: id });
    else if (!row.channel) problems.push({ code: 'channel.malformed', channelId: id });
    byId.set(id, row.conflict ? null : row.channel);
  }
  return { byId, problems };
}

function anyEnabled(index: ChannelIndex): boolean {
  return [...index.byId.values()].some((c) => c?.enabled === true);
}

function select(ids: readonly unknown[], index: ChannelIndex): MatrixResult {
  const problems = [...index.problems];
  const out: ChannelRef[] = [];
  const disabled: string[] = [];
  const unknown: string[] = [];
  let malformed = false;
  for (const id of new Set(ids)) {
    if (typeof id !== 'string' || id === '') {
      malformed = true;
      continue;
    }
    const c = index.byId.get(id);
    if (c === undefined) unknown.push(id);
    else if (c === null) continue; // already among the problems
    else if (!c.enabled) disabled.push(id);
    else out.push({ type: c.type, channelId: id });
  }
  if (malformed) problems.push({ code: 'route.malformed' });
  return { channels: out, disabledChannelIds: disabled, unknownChannelIds: unknown, problems };
}

/** Routing matrix: the channels of an event, disabled ones filtered out and reported. */
export function routeByMatrix(event: NotifyEvent, routes: readonly RouteRow[], channels: readonly Channel[]): MatrixResult {
  const rows: ReadonlyArray<Raw<RouteRow>> = listOf(routes);
  const events: readonly unknown[] = NOTIFY_EVENTS;
  // a row whose event cannot be read is reported (as a row without a channel)
  const ids = rows.filter((r) => r?.event === event || !events.includes(r?.event)).map((r) => (r?.event === event ? r.channelId : null));
  const result = select(ids, indexChannels(channels));
  if (NOTIFY_EVENTS.includes(event)) return result;
  return { channels: [], disabledChannelIds: [], unknownChannelIds: [], problems: [...result.problems, { code: 'routing.unknown_event' }] };
}

export interface PolicyTarget {
  readonly type: 'schedule' | 'user' | 'channel';
  readonly id: string;
}

/** Channels named directly by the targets of a policy step ({type:'channel'}). */
export function routeByPolicyStep(targets: readonly PolicyTarget[], channels: readonly Channel[]): MatrixResult {
  const rows: ReadonlyArray<Raw<PolicyTarget>> = listOf(targets);
  const other: readonly unknown[] = ['schedule', 'user'];
  return select(rows.filter((t) => !other.includes(t?.type)).map((t) => (t?.type === 'channel' ? t.id : null)), indexChannels(channels));
}

/**
 * The UI warns "nobody will learn about a failure" when the organisation has no enabled channel at all.
 * Rows that cannot be used (conflicting, malformed) do not count.
 */
export function hasNoEnabledChannel(channels: readonly Channel[]): boolean {
  return !anyEnabled(indexChannels(channels));
}

export type RoutingSource = 'matrix' | 'step' | 'personal';
const SOURCES: readonly RoutingSource[] = ['matrix', 'step', 'personal'];

/** A source that does not apply (for example no policy step) is simply left out; an empty list means "applies, chose nothing". */
export interface RoutingSources {
  readonly matrix?: readonly ChannelRef[];
  readonly step?: readonly ChannelRef[];
  readonly personal?: readonly ChannelRef[];
}

export type RoutingStrategy =
  /** Every present source adds channels. */
  | { readonly kind: 'union' }
  /** Only channels allowed by every present source (a type-only ref allows any channel of its type). */
  | { readonly kind: 'intersection' }
  /** The first source in this order that has a usable channel (it exists and is enabled) wins alone. */
  | { readonly kind: 'priority'; readonly order: readonly RoutingSource[] }
  /** One source alone. */
  | { readonly kind: 'only'; readonly source: RoutingSource };

export type RoutingResult =
  | { readonly status: 'ok'; readonly channels: readonly ChannelRef[]; readonly rejected: readonly ChannelRef[]; readonly problems: readonly RoutingProblem[] }
  /** Explicit "no channel at all": the incident must be shown with a warning, not dropped silently. */
  | {
      readonly status: 'no_channel';
      readonly reason: 'no_enabled_channel' | 'nothing_selected';
      readonly rejected: readonly ChannelRef[];
      readonly problems: readonly RoutingProblem[];
    };

function key(r: ChannelRef): string {
  return r.channelId === undefined ? `type:${r.type}` : `id:${r.type}:${r.channelId}`;
}

function unique(refs: readonly ChannelRef[]): ChannelRef[] {
  const byKey = new Map<string, ChannelRef>();
  for (const r of refs) if (!byKey.has(key(r))) byKey.set(key(r), r);
  return [...byKey.values()];
}

function allows(a: ChannelRef, b: ChannelRef): boolean {
  return a.type === b.type && (a.channelId === undefined || b.channelId === undefined || a.channelId === b.channelId);
}

function isSource(s: unknown): s is RoutingSource {
  return typeof s === 'string' && (SOURCES as readonly string[]).includes(s);
}

export type StrategyError = 'routing.unknown_strategy' | 'routing.unknown_source' | 'routing.empty_order' | 'routing.duplicate_source';

/** Strict check before saving a strategy. Routing itself falls back to union and reports. */
export function validateRoutingStrategy(strategy: RoutingStrategy): StrategyError[] {
  const s: Raw<{ kind: unknown; order: unknown; source: unknown }> = strategy;
  if (s?.kind === 'union' || s?.kind === 'intersection') return [];
  if (s?.kind === 'only') return isSource(s.source) ? [] : ['routing.unknown_source'];
  if (s?.kind !== 'priority' || !Array.isArray(s.order)) return ['routing.unknown_strategy'];
  const order: readonly unknown[] = s.order;
  if (!order.length) return ['routing.empty_order'];
  if (!order.every(isSource)) return ['routing.unknown_source'];
  return new Set(order).size === order.length ? [] : ['routing.duplicate_source'];
}

/** Never throws: an unknown strategy or source is reported; when it leaves nothing to go by, union is used. */
export function combineRouting(sources: RoutingSources, strategy: RoutingStrategy, orgChannels: readonly Channel[]): RoutingResult {
  const index = indexChannels(orgChannels);
  const problems = [...index.problems];
  let unreadable = false;
  const refsOf = (s: RoutingSource): ChannelRef[] | null => {
    const v = sources[s];
    if (v === undefined || v === null) return null;
    const list = listOf(v);
    const readable = list.filter((r) => {
      const raw: Raw<ChannelRef> = r;
      return CHANNEL_TYPES.includes(raw?.type) && (raw?.channelId === undefined || typeof raw.channelId === 'string');
    });
    if (readable.length !== list.length || list !== v) unreadable = true;
    return readable;
  };
  const refs = { matrix: refsOf('matrix'), step: refsOf('step'), personal: refsOf('personal') };
  if (unreadable) problems.push({ code: 'route.malformed' });

  // A concrete channel must exist, be enabled and have the stated type.
  const usable = (r: ChannelRef): boolean => {
    if (r.channelId === undefined) return true;
    const c = index.byId.get(r.channelId);
    return c?.enabled === true && c.type === r.type;
  };

  const union = (): ChannelRef[] => SOURCES.flatMap((s) => refs[s] ?? []);
  const errors = validateRoutingStrategy(strategy);
  let chosen: ChannelRef[] = [];
  if (errors.includes('routing.unknown_strategy') || errors.includes('routing.empty_order')) {
    problems.push({ code: 'routing.unknown_strategy' });
    chosen = union();
  } else if (strategy.kind === 'union') {
    chosen = union();
  } else if (strategy.kind === 'intersection') {
    const present = SOURCES.flatMap((s) => (refs[s] ? [refs[s]] : []));
    chosen = union().filter((r) => present.every((p) => p.some((o) => allows(o, r))));
    // a type-only ref is redundant when a usable concrete channel of its type survived
    const concrete = new Set(chosen.filter((r) => r.channelId !== undefined && usable(r)).map((r) => r.type));
    chosen = chosen.filter((r) => r.channelId !== undefined || !concrete.has(r.type));
  } else {
    if (errors.includes('routing.unknown_source')) problems.push({ code: 'routing.unknown_source' });
    const order = (strategy.kind === 'only' ? [strategy.source] : strategy.order).filter(isSource);
    if (!order.length) chosen = union();
    for (const s of order) {
      // the refs of a source that was passed over stay in the list only to be reported as rejected
      chosen = [...chosen, ...(refs[s] ?? [])];
      if (chosen.some(usable)) break;
    }
  }

  const all = unique(chosen);
  const channels = all.filter(usable);
  const rejected = all.filter((r) => !usable(r));
  if (channels.length) return { status: 'ok', channels, rejected, problems };
  return { status: 'no_channel', reason: anyEnabled(index) ? 'nothing_selected' : 'no_enabled_channel', rejected, problems };
}

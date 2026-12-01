// Channel selection. Three independent sources (routes matrix, policy step targets, personal rules) and an explicit
// strategy to combine them: which of them wins is the open question Q-21, so the strategy has no default.

export type NotifyEvent = 'warning' | 'critical' | 'escalation' | 'recovery' | 'digest';
export type ChannelType = 'telegram' | 'email' | 'webhook' | 'push';

export const NOTIFY_EVENTS: readonly NotifyEvent[] = ['warning', 'critical', 'escalation', 'recovery', 'digest'];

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

export interface MatrixResult {
  readonly channels: readonly ChannelRef[];
  /** Routes that point to a disabled channel. */
  readonly disabledChannelIds: readonly string[];
  /** Routes that point to a channel that does not exist (stale row). */
  readonly unknownChannelIds: readonly string[];
}

function indexChannels(channels: readonly Channel[]): Map<string, Channel> {
  const byId = new Map<string, Channel>();
  for (const c of channels) {
    if (byId.has(c.id)) throw new RangeError('duplicate channel id: ' + c.id);
    byId.set(c.id, c);
  }
  return byId;
}

function refOf(c: Channel): ChannelRef {
  return { type: c.type, channelId: c.id };
}

/** Routing matrix: the channels of an event, disabled ones filtered out and reported. */
export function routeByMatrix(event: NotifyEvent, routes: readonly RouteRow[], channels: readonly Channel[]): MatrixResult {
  if (!NOTIFY_EVENTS.includes(event)) throw new RangeError('unknown event');
  const byId = indexChannels(channels);
  const seen = new Set<string>();
  const out: ChannelRef[] = [];
  const disabled: string[] = [];
  const unknown: string[] = [];
  for (const r of routes) {
    if (r.event !== event || seen.has(r.channelId)) continue;
    seen.add(r.channelId);
    const c = byId.get(r.channelId);
    if (!c) unknown.push(r.channelId);
    else if (!c.enabled) disabled.push(c.id);
    else out.push(refOf(c));
  }
  return { channels: out, disabledChannelIds: disabled, unknownChannelIds: unknown };
}

export interface PolicyTarget {
  readonly type: 'schedule' | 'user' | 'channel';
  readonly id: string;
}

/** Channels named directly by the targets of a policy step ({type:'channel'}). */
export function routeByPolicyStep(targets: readonly PolicyTarget[], channels: readonly Channel[]): MatrixResult {
  const byId = indexChannels(channels);
  const seen = new Set<string>();
  const out: ChannelRef[] = [];
  const disabled: string[] = [];
  const unknown: string[] = [];
  for (const t of targets) {
    if (t.type !== 'channel' || seen.has(t.id)) continue;
    seen.add(t.id);
    const c = byId.get(t.id);
    if (!c) unknown.push(t.id);
    else if (!c.enabled) disabled.push(c.id);
    else out.push(refOf(c));
  }
  return { channels: out, disabledChannelIds: disabled, unknownChannelIds: unknown };
}

/** The UI warns "nobody will learn about a failure" when the organisation has no enabled channel at all. */
export function hasNoEnabledChannel(channels: readonly Channel[]): boolean {
  return !channels.some((c) => c.enabled);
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
  /** The first present non-empty source in this order wins alone. */
  | { readonly kind: 'priority'; readonly order: readonly RoutingSource[] }
  /** One source alone. */
  | { readonly kind: 'only'; readonly source: RoutingSource };

export type RoutingResult =
  | { readonly status: 'ok'; readonly channels: readonly ChannelRef[]; readonly rejected: readonly ChannelRef[] }
  /** Explicit "no channel at all": the incident must be shown with a warning, not dropped silently. */
  | { readonly status: 'no_channel'; readonly reason: 'no_enabled_channel' | 'nothing_selected'; readonly rejected: readonly ChannelRef[] };

function key(r: ChannelRef): string {
  return r.channelId === undefined ? `type:${r.type}` : `id:${r.channelId}:${r.type}`;
}

function unique(refs: readonly ChannelRef[]): ChannelRef[] {
  const seen = new Set<string>();
  const out: ChannelRef[] = [];
  for (const r of refs) {
    const k = key(r);
    if (!seen.has(k)) {
      seen.add(k);
      out.push(r);
    }
  }
  return out;
}

function allows(a: ChannelRef, b: ChannelRef): boolean {
  return a.type === b.type && (a.channelId === undefined || b.channelId === undefined || a.channelId === b.channelId);
}

function isSource(s: unknown): s is RoutingSource {
  return typeof s === 'string' && (SOURCES as readonly string[]).includes(s);
}

/** Throws RangeError for an unknown strategy or source: that is a programming error, not data. */
export function combineRouting(sources: RoutingSources, strategy: RoutingStrategy, orgChannels: readonly Channel[]): RoutingResult {
  const byId = indexChannels(orgChannels);
  const present = SOURCES.flatMap((s) => (sources[s] ? [sources[s]] : []));
  let chosen: ChannelRef[] = [];

  switch (strategy.kind) {
    case 'union':
      chosen = present.flat();
      break;
    case 'intersection': {
      const all = present.flat();
      chosen = present.length
        ? all.filter((r) => present.every((p) => p.some((o) => allows(o, r))))
        : [];
      // a type-only ref is redundant when a concrete channel of its type survived
      const concrete = new Set(chosen.filter((r) => r.channelId !== undefined).map((r) => r.type));
      chosen = chosen.filter((r) => r.channelId !== undefined || !concrete.has(r.type));
      break;
    }
    case 'priority':
      for (const s of strategy.order) {
        if (!isSource(s)) throw new RangeError('unknown routing source');
        const v = sources[s];
        if (v && v.length) {
          chosen = [...v];
          break;
        }
      }
      break;
    case 'only':
      if (!isSource(strategy.source)) throw new RangeError('unknown routing source');
      chosen = [...(sources[strategy.source] ?? [])];
      break;
    default:
      throw new RangeError('unknown routing strategy');
  }

  // Recheck against the organisation: a concrete channel must exist, be enabled and have the stated type.
  const channels: ChannelRef[] = [];
  const rejected: ChannelRef[] = [];
  for (const r of unique(chosen)) {
    if (r.channelId === undefined) channels.push(r);
    else {
      const c = byId.get(r.channelId);
      if (c && c.enabled && c.type === r.type) channels.push(r);
      else rejected.push(r);
    }
  }
  if (channels.length) return { status: 'ok', channels, rejected };
  return { status: 'no_channel', reason: hasNoEnabledChannel(orgChannels) ? 'no_enabled_channel' : 'nothing_selected', rejected };
}

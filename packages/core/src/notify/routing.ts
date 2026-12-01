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

function refOf(c: Channel): ChannelRef {
  return { type: c.type, channelId: c.id };
}

/** Routing matrix: the channels of an event, disabled ones filtered out and reported. */
export function routeByMatrix(event: NotifyEvent, routes: readonly RouteRow[], channels: readonly Channel[]): MatrixResult {
  const byId = new Map(channels.map((c) => [c.id, c]));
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
  const byId = new Map(channels.map((c) => [c.id, c]));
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

/** A source that does not apply (for example no policy step) is simply left out; an empty list means "applies, chose nothing". */
export interface RoutingSources {
  readonly matrix?: readonly ChannelRef[];
  readonly step?: readonly ChannelRef[];
  readonly personal?: readonly ChannelRef[];
}

export type RoutingStrategy =
  /** Every present source adds channels. */
  | { readonly kind: 'union' }
  /** Only channel types chosen by every present source. */
  | { readonly kind: 'intersection' }
  /** The first present non-empty source in this order wins alone. */
  | { readonly kind: 'priority'; readonly order: readonly RoutingSource[] }
  /** One source alone. */
  | { readonly kind: 'only'; readonly source: RoutingSource };

export type RoutingResult =
  | { readonly status: 'ok'; readonly channels: readonly ChannelRef[] }
  /** Explicit "no channel at all": the incident must be shown with a warning, not dropped silently. */
  | { readonly status: 'no_channel'; readonly reason: 'no_enabled_channel' | 'nothing_selected' };

function key(r: ChannelRef): string {
  return r.channelId === undefined ? `type:${r.type}` : `id:${r.channelId}`;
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

export function combineRouting(sources: RoutingSources, strategy: RoutingStrategy, orgChannels: readonly Channel[]): RoutingResult {
  const present: Array<readonly ChannelRef[]> = [];
  const get = (s: RoutingSource): readonly ChannelRef[] | undefined => sources[s];
  let chosen: ChannelRef[] = [];

  switch (strategy.kind) {
    case 'union': {
      for (const s of ['matrix', 'step', 'personal'] as const) {
        const v = get(s);
        if (v) chosen.push(...v);
      }
      break;
    }
    case 'intersection': {
      for (const s of ['matrix', 'step', 'personal'] as const) {
        const v = get(s);
        if (v) present.push(v);
      }
      const first = present[0];
      if (first) {
        const typeSets = present.map((p) => new Set(p.map((r) => r.type)));
        chosen = first.filter((r) => typeSets.every((t) => t.has(r.type)));
      }
      break;
    }
    case 'priority': {
      for (const s of strategy.order) {
        const v = get(s);
        if (v && v.length) {
          chosen = [...v];
          break;
        }
      }
      break;
    }
    case 'only': {
      chosen = [...(get(strategy.source) ?? [])];
      break;
    }
  }

  const channels = unique(chosen);
  if (channels.length) return { status: 'ok', channels };
  return { status: 'no_channel', reason: hasNoEnabledChannel(orgChannels) ? 'no_enabled_channel' : 'nothing_selected' };
}

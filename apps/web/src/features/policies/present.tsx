import { CalendarDots } from '@phosphor-icons/react/dist/ssr/CalendarDots';
import { DeviceMobile } from '@phosphor-icons/react/dist/ssr/DeviceMobile';
import { EnvelopeSimple } from '@phosphor-icons/react/dist/ssr/EnvelopeSimple';
import { PaperPlaneTilt } from '@phosphor-icons/react/dist/ssr/PaperPlaneTilt';
import { User } from '@phosphor-icons/react/dist/ssr/User';
import { WebhooksLogo } from '@phosphor-icons/react/dist/ssr/WebhooksLogo';
import { Warning } from '@phosphor-icons/react/dist/ssr/Warning';
import type { ReactNode } from 'react';
import { isCheckKind, type CheckKind } from './contract';
import type { MessageKey } from './messages';
import type { messages } from './messages';
import type { Directory, Target } from './model';

export type Translate = ReturnType<typeof messages.useT>;

const ICON = { size: 14, 'aria-hidden': true } as const;

export function channelIcon(type: string): ReactNode {
  switch (type) {
    case 'telegram': return <PaperPlaneTilt {...ICON} />;
    case 'email': return <EnvelopeSimple {...ICON} />;
    case 'webhook': return <WebhooksLogo {...ICON} />;
    case 'push': return <DeviceMobile {...ICON} />;
    default: return <Warning {...ICON} />;
  }
}

export interface TargetView {
  readonly text: string;
  readonly icon: ReactNode;
  /** A channel that is switched off, or a recipient that no longer exists: not quiet. */
  readonly problem: boolean;
  readonly channel: boolean;
}

export function layerText(layer: string, t: Translate): string {
  return layer === 'secondary' ? t('layerSecondary') : t('layerPrimary');
}

/** `opaque`: the member may not read the company's people, schedules and channels (limited scope): a neutral placeholder, never a guess. */
export function targetView(target: Target, dir: Directory, t: Translate, opaque = false): TargetView {
  if (opaque) {
    const icon = target.type === 'user' ? <User {...ICON} /> : target.type === 'channel' ? <PaperPlaneTilt {...ICON} /> : <CalendarDots {...ICON} />;
    return { text: t('recipientHidden'), icon, problem: false, channel: target.type === 'channel' };
  }
  if (target.type === 'user') {
    const p = dir.people.find((x) => x.id === target.userId);
    return { text: p?.name ?? t('unknownTarget'), icon: <User {...ICON} />, problem: p === undefined, channel: false };
  }
  if (target.type === 'channel') {
    const c = dir.channels.find((x) => x.id === target.channelId);
    if (c === undefined) return { text: t('unknownTarget'), icon: <Warning {...ICON} />, problem: true, channel: true };
    return { text: c.enabled ? c.name : `${c.name} (${t('channelOff')})`, icon: channelIcon(c.type), problem: !c.enabled, channel: true };
  }
  const s = dir.schedules.find((x) => x.id === target.scheduleId);
  if (s === undefined) return { text: t('unknownTarget'), icon: <Warning {...ICON} />, problem: true, channel: false };
  return { text: `${s.name}, ${layerText(target.layer, t)}`, icon: <CalendarDots {...ICON} />, problem: !s.schedule.layers.some((l) => l.kind === target.layer), channel: false };
}

export function targetValue(t: Target): string {
  return t.type === 'user' ? `user:${t.userId}` : t.type === 'channel' ? `channel:${t.channelId}` : `schedule:${t.layer}:${t.scheduleId}`;
}

export function parseTargetValue(value: string): Target | null {
  const [kind, a, ...rest] = value.split(':');
  if (kind === 'user' && a !== undefined) return { type: 'user', userId: [a, ...rest].join(':') };
  if (kind === 'channel' && a !== undefined) return { type: 'channel', channelId: [a, ...rest].join(':') };
  if (kind === 'schedule' && (a === 'primary' || a === 'secondary') && rest.length > 0) return { type: 'schedule', scheduleId: rest.join(':'), layer: a };
  return null;
}

const ISSUE_KEYS: Readonly<Record<string, MessageKey>> = {
  name_required: 'issue_name_required',
  name_long: 'issue_name_long',
  pause_out_of_range: 'issue_pause_out_of_range',
  bad_version: 'issue_bad_version',
  repeat_times_invalid: 'issue_repeat_times_invalid',
  no_levels: 'issue_no_levels',
  too_many_levels: 'issue_too_many_levels',
  delay_out_of_range: 'issue_delay_out_of_range',
  no_targets: 'issue_no_targets',
  too_many_targets: 'issue_too_many_targets',
  duplicate_target: 'issue_duplicate_target',
  unknown_user: 'issue_unknown_user',
  unknown_channel: 'issue_unknown_channel',
  unknown_schedule: 'issue_unknown_schedule',
  unknown_layer: 'issue_unknown_layer',
  bad_target_type: 'issue_bad_target_type',
  bad_id: 'issue_bad_id',
  snapshot_too_large: 'issue_snapshot_too_large',
  bindings_none: 'issue_bindings_none',
  bindings_too_many: 'issue_bindings_too_many',
  binding_duplicate: 'issue_binding_duplicate',
  binding_unknown_service: 'issue_binding_unknown_service',
  binding_bad_value: 'issue_binding_bad_value',
};

/** Names of the kinds of checks a binding may name (the names of features/checks, kept here: this feature has its own texts). */
export const KIND_KEYS: Readonly<Record<CheckKind, MessageKey>> = {
  http: 'kindHttp',
  ssl: 'kindSsl',
  dns: 'kindDns',
  tcp: 'kindTcp',
  postgres: 'kindPostgres',
  redis: 'kindRedis',
  rabbitmq: 'kindRabbitmq',
  kafka: 'kindKafka',
  k8s: 'kindK8s',
  node: 'kindNode',
  heartbeat: 'kindHeartbeat',
};

/** A kind of a newer server keeps its own word. */
export function kindText(kind: string, t: Translate): string {
  return isCheckKind(kind) ? t(KIND_KEYS[kind]) : kind;
}

export function severityText(severity: string | null, t: Translate): string {
  return severity === 'critical' ? t('sevCritical') : severity === 'warning' ? t('sevWarning') : severity === null ? t('sevAny') : severity;
}

/** The service of a binding: "any", its name, a placeholder for a member who may not read names, or "unknown" (gone, or not listed). */
export function bindingServiceText(serviceId: string | null, dir: Directory | null, t: Translate): string {
  if (serviceId === null) return t('bindAnyService');
  if (dir === null) return t('bindService');
  return dir.services.find((s) => s.id === serviceId)?.name ?? t('bindServiceUnknown');
}

export function issueText(code: string, t: Translate): string {
  return t(ISSUE_KEYS[code] ?? 'issue_other');
}

const NOBODY_KEYS: Readonly<Record<string, MessageKey>> = {
  no_layer: 'nobody_no_layer',
  invalid_layer: 'nobody_invalid_layer',
  invalid_schedule: 'nobody_invalid_schedule',
  all_on_vacation: 'nobody_all_on_vacation',
  same_as_primary: 'nobody_same_as_primary',
  unknown_schedule: 'nobody_unknown_schedule',
  invalid_target: 'nobody_invalid_target',
  no_targets: 'nobody_no_targets',
};

const reasonText = (reason: string, t: Translate): string => t(NOBODY_KEYS[reason] ?? 'nobody_invalid_target');

export function nobodyText(reason: string, t: Translate): string {
  return t('nobody', { reason: reasonText(reason, t) });
}

/** Q-40: a person paged because nobody was on call: to whom ("to admins") and why. */
export function fallbackText(name: string, fallback: { readonly to: string; readonly reason: string }, t: Translate): string {
  return t(fallback.to === 'admins' ? 'fallbackAdmins' : 'fallbackMembers', { name, reason: reasonText(fallback.reason, t) });
}

export function offsetText(min: number, t: Translate): string {
  return min < 60 ? t('offset', { min }) : t('offsetHours', { hours: Math.floor(min / 60), min: String(min % 60).padStart(2, '0') });
}

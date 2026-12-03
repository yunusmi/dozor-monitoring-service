import { useMemo } from 'react';
import { useFormat } from '../../app/public';
import type { IncidentRecord } from './contract';
import { messages } from './messages';
import { cleanForDisplay, durationParts } from './text';

export type TagKind = 'accent' | 'outline' | 'neutral';

/** Words for statuses, severities, owners and durations, shared by the list and the incident. `userId` is the signed-in member. */
export function useIncidentWords(userId: string) {
  const t = messages.useT();
  const f = useFormat();
  return useMemo(() => {
    const duration = (ms: number): string => {
      const p = durationParts(ms);
      if (p.days > 0) return t('durDay', { days: p.days, hours: p.hours });
      if (p.hours > 0) return t('durHour', { hours: p.hours, minutes: p.minutes });
      if (p.minutes > 0) return t('durMin', { minutes: p.minutes });
      return t('durLess');
    };
    return {
      /** Healthy is grey: only a state that still needs somebody is accented. An unknown status is shown as sent, in grey. */
      status(i: Pick<IncidentRecord, 'status' | 'acked_by'>): { text: string; kind: TagKind } {
        switch (i.status) {
          case 'triggered': return { text: t('stTriggered'), kind: 'accent' };
          case 'acknowledged': return { text: i.acked_by === userId ? t('stAckedByMe') : t('stAcknowledged'), kind: 'accent' };
          case 'resolved': return { text: t('stResolved'), kind: 'neutral' };
          default: return { text: cleanForDisplay(i.status, 40), kind: 'neutral' };
        }
      },
      severity: (severity: string): string => (severity === 'critical' ? t('sevCritical') : severity === 'warning' ? t('sevWarning') : cleanForDisplay(severity, 40)),
      owner(ackedBy: string | null): string {
        if (ackedBy === null) return t('ownerNone');
        return ackedBy === userId ? t('ownerMe') : t('ownerMember');
      },
      duration,
      /** How long an incident lasted (resolved) or lasts (open, against `now`). null when the times do not parse. */
      lasted(i: Pick<IncidentRecord, 'started_at' | 'resolved_at'>, now: number): string | null {
        const start = Date.parse(i.started_at);
        const end = i.resolved_at === null ? now : Date.parse(i.resolved_at);
        return Number.isNaN(start) || Number.isNaN(end) ? null : duration(Math.max(0, end - start));
      },
      started: (iso: string): string => {
        try { return f.dateTime(iso); } catch { return iso; }
      },
      time: (iso: string): string => {
        try { return f.time(iso); } catch { return iso; }
      },
    };
  }, [t, f, userId]);
}

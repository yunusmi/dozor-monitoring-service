import { useQueryClient } from '@tanstack/react-query';
import { useEffect, useMemo, useState } from 'react';
import { useApi, useSession } from '../services';
import { DesktopAlerts } from './DesktopAlerts';
import { IncidentCards } from './incident-card/IncidentCards';
import { NotifyPrompt } from './incident-card/NotifyPrompt';
import { createHttpCardSource, type CardSource } from './incident-card/source';
import { watchKey } from './watch';

/** Demo data (import.meta.env.DOZOR_DEMO_DATA, app/demo/env.d.ts) has no API: the card reads incident-card/fake.ts. */
const DEMO = import.meta.env.DOZOR_DEMO_DATA;

/**
 * The live parts of the shell, in ONE lazy chunk (the first download stays within its budget, build/budget.ts): the desktop
 * alerts (M13), the incident card and the offer of browser notifications (T-559).
 */

/** One demo source per company for the card and the offer together (one fake "failure" per visit). */
const demoSources = new Map<string, Promise<CardSource>>();

/** The API, or the demo source (null while it loads). */
function useCardSource(): CardSource | null {
  const api = useApi();
  const client = useQueryClient();
  const orgId = useSession().company?.id ?? '';
  const http = useMemo(() => (DEMO ? null : createHttpCardSource(api, orgId)), [api, orgId]);
  const [demo, setDemo] = useState<CardSource | null>(null);
  useEffect(() => {
    if (!DEMO) return undefined;
    let cancelled = false;
    let pending = demoSources.get(orgId);
    if (pending === undefined) {
      pending = import('./incident-card/fake').then((m) => m.createFakeCardSource(() => { void client.invalidateQueries({ queryKey: watchKey(orgId) }); }));
      demoSources.set(orgId, pending);
    }
    void pending.then((fake) => { if (!cancelled) setDemo(fake); });
    return () => { cancelled = true; };
  }, [client, orgId]);
  return http ?? demo;
}

export function ShellLive() {
  const source = useCardSource();
  const { snapshot, company } = useSession();
  return (
    <>
      <DesktopAlerts />
      {source !== null && <IncidentCards key={`${snapshot.user.id}:${company?.id ?? ''}`} source={source} />}
    </>
  );
}

/** Not in the demo: its desktop alerts are off (DesktopAlerts.tsx), so an offer to turn them on would promise nothing. */
export function ShellNotifyPrompt() {
  const source = useCardSource();
  const { snapshot, company } = useSession();
  return DEMO || source === null ? null : <NotifyPrompt key={`${snapshot.user.id}:${company?.id ?? ''}`} source={source} />;
}

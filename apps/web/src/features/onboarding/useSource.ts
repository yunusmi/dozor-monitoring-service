import { useEffect, useMemo, useState } from 'react';
import { useApi } from '../../app/public';
import { createHttpOnboardingSource, type OnboardingSource } from './source';

// Demo data (import.meta.env.DOZOR_DEMO_DATA, app/demo/env.d.ts: `vite --mode demo` or the public demo build) has no API: the fake source is loaded instead; a production build drops the branch and the import.

let demoSource: Promise<OnboardingSource> | null = null;

function loadDemo(): Promise<OnboardingSource> {
  demoSource ??= import('./fake').then((m) => {
    // the items of the O4 mockup
    const fake = m.createFakeOnboardingSource({
      discovered: [
        { kind: 'postgres', host: '10.0.4.12', port: 5432 },
        { kind: 'redis', host: '10.0.4.20', port: 6379 },
        { kind: 'rabbitmq', host: '10.0.4.31', port: 15672 },
      ],
    });
    // the demo agent connects a few seconds after the command is shown
    setTimeout(() => { fake.connect(); }, 6000);
    return fake;
  });
  return demoSource;
}

/** The source of the screens: HTTP in the app, the fake in demo mode (null for a moment while it loads). */
export function useOnboardingSource(): OnboardingSource | null {
  const api = useApi();
  const http = useMemo(() => createHttpOnboardingSource(api), [api]);
  const [demo, setDemo] = useState<OnboardingSource | null>(null);
  useEffect(() => {
    if (!import.meta.env.DOZOR_DEMO_DATA) return undefined;
    let alive = true;
    void loadDemo().then((s) => { if (alive) setDemo(s); });
    return () => { alive = false; };
  }, []);
  return import.meta.env.DOZOR_DEMO_DATA ? demo : http;
}

import { useEffect, useMemo, useState } from 'react';
import { useApi } from '../../app/public';
import { createHttpOnboardingSource, type OnboardingSource } from './source';

/** Demo mode (`vite --mode demo`) has no API: it brings the fake source. A production build never reaches that branch (the constant is false, the import is dropped). */
const DEMO = import.meta.env.DEV && import.meta.env.MODE === 'demo';

let demoSource: Promise<OnboardingSource> | null = null;

function loadDemo(): Promise<OnboardingSource> {
  demoSource ??= import('./fake').then((m) => {
    const fake = m.createFakeOnboardingSource();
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
    if (!DEMO) return undefined;
    let alive = true;
    void loadDemo().then((s) => { if (alive) setDemo(s); });
    return () => { alive = false; };
  }, []);
  return DEMO ? demo : http;
}

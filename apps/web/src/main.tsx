import '@dozor/ui/tokens';
import { StrictMode } from 'react';
import { createRoot } from 'react-dom/client';
import { API_ASSUMPTIONS, TIME_ZONE_POLICY } from './app/assumptions';
import { createApp } from './app/boot';
import { featureLoaders } from './app/discover';
import { preloadErrorScreen } from './features/states/ErrorScreen';
import { hasUnsavedForm, reloadOnce } from './features/states/update';
// LAST: at equal specificity the later stylesheet wins, and app.css must win over the kit's own (shell, menu, dialog) rules.
import './app/app.css';

const container = document.getElementById('root');
if (container === null) throw new Error('index.html has no #root');

const strict = import.meta.env.DEV || import.meta.env.MODE === 'test';
// DEMO MODE (`vite --mode demo`): a fake owner session and fake pages, to look at the panel before the API and the features exist.
// Both conditions start with `import.meta.env.DEV`, which is false in a production build, so the branches and the modules behind
// them (fake session, demo pages) are removed from the bundle even if a variable is set by mistake.
const demo = import.meta.env.DEV && import.meta.env.MODE === 'demo';
const fake = import.meta.env.DEV && (demo || import.meta.env.VITE_DOZOR_FAKE_SESSION === 'true');

// the demo clock: the sample data describes one moment (app/demo/clock.ts), as in the public demo
if (demo) (await import('./app/demo/clock')).installDemoClock();

const app = await createApp({
  loaders: featureLoaders,
  // demo pages give way to real features (a real `incidents` feature replaces the demo one, no clash)
  ...(demo ? { optionalLoaders: (await import('./app/demo')).demoLoaders } : {}),
  strict,
  apiBase: API_ASSUMPTIONS.apiBase,
  csrf: API_ASSUMPTIONS.csrf,
  timeZonePolicy: TIME_ZONE_POLICY,
  companiesPath: API_ASSUMPTIONS.companiesPath,
  wsUrl: demo || import.meta.env.VITE_DOZOR_WS === 'false' ? null : `${window.location.protocol === 'https:' ? 'wss' : 'ws'}://${window.location.host}${API_ASSUMPTIONS.wsPath}`,
  ...(fake ? { bootstrap: (await import('./app/session/fake')).createFakeBootstrap() } : {}),
});

// A release removed the files this open page still asks for (ERRORS.md "update"): reload once by ourselves unless an unsaved form is on
// screen. Otherwise the import fails on, and the route's error page shows "Вышла новая версия" (features/states/update.ts: never a loop).
window.addEventListener('vite:preloadError', (event) => {
  if (reloadOnce({ dirty: hasUnsavedForm(app.router.history) })) event.preventDefault();
});

createRoot(container).render(<StrictMode>{app.element}</StrictMode>);
// the error pages are a chunk of their own: fetched now, while the files of this release and the network are surely there
preloadErrorScreen();

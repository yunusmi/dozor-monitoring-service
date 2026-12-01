import '@dozor/ui/tokens';
import './app/app.css';
import { StrictMode } from 'react';
import { createRoot } from 'react-dom/client';
import { API_ASSUMPTIONS, TIME_ZONE_POLICY } from './app/assumptions';
import { createApp } from './app/boot';
import { featureLoaders } from './app/discover';

const container = document.getElementById('root');
if (container === null) throw new Error('index.html has no #root');

const strict = import.meta.env.DEV || import.meta.env.MODE === 'test';
// The fake owner session exists in development only: `import.meta.env.DEV` is false in a production build, so the branch and the
// fake module are removed from the bundle even if the variable is set by mistake.
const fake = import.meta.env.DEV && import.meta.env.VITE_DOZOR_FAKE_SESSION === 'true';

const app = await createApp({
  loaders: featureLoaders,
  strict,
  apiBase: API_ASSUMPTIONS.apiBase,
  csrf: API_ASSUMPTIONS.csrf,
  timeZonePolicy: TIME_ZONE_POLICY,
  companiesPath: API_ASSUMPTIONS.companiesPath,
  wsUrl: import.meta.env.VITE_DOZOR_WS === 'false' ? null : `${window.location.protocol === 'https:' ? 'wss' : 'ws'}://${window.location.host}${API_ASSUMPTIONS.wsPath}`,
  ...(fake ? { bootstrap: (await import('./app/session/fake')).createFakeBootstrap() } : {}),
});

createRoot(container).render(<StrictMode>{app.element}</StrictMode>);

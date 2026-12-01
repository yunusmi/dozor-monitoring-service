import '@dozor/ui/tokens';
import './app/app.css';
import { StrictMode } from 'react';
import { createRoot } from 'react-dom/client';
import { createApp } from './app/boot';
import { featureLoaders } from './app/discover';

const container = document.getElementById('root');
if (container === null) throw new Error('index.html has no #root');

const strict = import.meta.env.DEV || import.meta.env.MODE === 'test';
const fake = import.meta.env.VITE_DOZOR_FAKE_SESSION === 'true';

const app = await createApp({
  loaders: featureLoaders,
  strict,
  apiBase: '/api/v1',
  // OPEN QUESTION (backend): the CSRF strategy is not fixed yet. double-submit is the choice here until it is; change it in this one place.
  csrf: { strategy: 'double-submit', cookieName: 'dozor_csrf', headerName: 'X-CSRF-Token' },
  // OPEN QUESTION (product): whose time zone is shown, the profile's or the company's.
  timeZonePolicy: 'profile-first',
  // OPEN QUESTION (API): the call that lists the user's companies is not in API.md.
  companiesPath: '/me/orgs',
  wsUrl: import.meta.env.VITE_DOZOR_WS === 'false' ? null : `${window.location.protocol === 'https:' ? 'wss' : 'ws'}://${window.location.host}/ws`,
  ...(fake ? { bootstrap: (await import('./app/session/fake')).createFakeBootstrap() } : {}),
});

createRoot(container).render(<StrictMode>{app.element}</StrictMode>);

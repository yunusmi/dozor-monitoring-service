import '@dozor/ui/tokens';
import { StrictMode } from 'react';
import { createRoot } from 'react-dom/client';
import { App } from './App';
import { AdminApiError, type AdminApi } from './api/types';
// LAST: at equal specificity the later stylesheet wins.
import './app.css';

const container = document.getElementById('root');
if (container === null) throw new Error('index.html has no #root');

// The real operator API comes with T-198. Until then only a dev build has an API (the fake); a production build refuses honestly
// instead of showing invented data. `import.meta.env.DEV` is false in a production build, so the fake is dropped from the bundle.
const unwired: AdminApi = {
  health: () => Promise.reject(new AdminApiError('unavailable')),
  companies: () => Promise.reject(new AdminApiError('unavailable')),
};
// The fake is loaded by a dynamic import inside the DEV branch: production does not depend on tree-shaking.
const api: AdminApi = import.meta.env.DEV ? (await import('./api/fake')).createFakeAdminApi() : unwired;

createRoot(container).render(
  <StrictMode>
    <App api={api} />
  </StrictMode>,
);

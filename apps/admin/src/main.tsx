import '@dozor/ui/tokens';
import { StrictMode } from 'react';
import { createRoot } from 'react-dom/client';
import { App } from './App';
import { createHttpAdminApi } from './api/http';
// LAST: at equal specificity the later stylesheet wins.
import './app.css';

const container = document.getElementById('root');
if (container === null) throw new Error('index.html has no #root');

// The real operator API (T-198) in every build, on the same origin: vite proxies /api in dev, the reverse proxy of the admin host in
// production (vite.config.ts). The fake of api/fake.ts is for tests only and is not imported here.
const api = createHttpAdminApi();

createRoot(container).render(
  <StrictMode>
    <App api={api} />
  </StrictMode>,
);

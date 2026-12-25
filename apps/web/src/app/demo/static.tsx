import '@dozor/ui/tokens';
import { createRoot } from 'react-dom/client';
import { TIME_ZONE_POLICY } from '../assumptions';
import { createApp } from '../boot';
import { createFakeBootstrap } from '../session/fake';
import { demoLoaders } from './index';
import { offlineFetch } from './offline';
import '../app.css';
import './static.css';

const container = document.getElementById('root');
if (!container) throw new Error('Missing demo root');
const app = await createApp({
  loaders: demoLoaders,
  bootstrap: createFakeBootstrap(),
  strict: true,
  wsUrl: null,
  apiBase: '',
  companiesPath: '',
  createChannel: undefined,
  fetch: offlineFetch,
  csrf: { strategy: 'fetch-metadata' },
  timeZonePolicy: TIME_ZONE_POLICY,
});

createRoot(container).render(<>
  <div className="public-demo-label" role="note">Демоверсия · Пример данных <span lang="en">Demo · Sample data</span></div>
  {app.element}
</>);

import '@dozor/ui/tokens';
import { createRoot } from 'react-dom/client';
import { TIME_ZONE_POLICY } from '../assumptions';
import { createApp } from '../boot';
import { featureLoaders } from '../discover';
import { createFakeBootstrap } from '../session/fake';
import { installDemoClock } from './clock';
import { demoLoaders } from './index';
import { offlineFetch } from './offline';
import '../app.css';
import './static.css';

// The public demo (build/public-demo.ts): the real screens of every feature on their fake sources (import.meta.env.DOZOR_DEMO_DATA, set by the define of
// that build), a fake owner session, no network at all. The demo pages of app/demo give way to the real features, as in `vite --mode demo`.
if (!import.meta.env.DOZOR_DEMO_DATA) throw new Error('The static demo needs the define of build/public-demo.ts');
// before the first screen: the sample data describes one moment, and every visit starts there (clock.ts)
installDemoClock();

const container = document.getElementById('root');
if (!container) throw new Error('Missing demo root');
const app = await createApp({
  loaders: featureLoaders,
  optionalLoaders: demoLoaders,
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

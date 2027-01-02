import { useRouterState } from '@tanstack/react-router';
import { ErrorScreen, type ErrorKind } from './ErrorScreen';

// DEVELOPMENT ONLY (feature.ts adds the routes under `import.meta.env.DEV`, so a production build has neither the routes nor this
// module): every error page with sample values, to look at them and take the screenshots of the acceptance (ru/en, dark/light, 1280/390).
//   /dev/error-pages?kind=notFound&entity=incident     inside the panel (needs a session: `vite --mode demo`)
//   /dev/error-pages/screen?kind=gone&reset=1          on the whole window
// `kind` is one of ErrorKind; `until=HH:MM` sets the planned end of maintenance (default 15:30 today).

const KINDS: readonly ErrorKind[] = ['notFound', 'forbidden', 'noCompany', 'signedOut', 'gone', 'rateLimited', 'server', 'unavailable', 'maintenance', 'offline', 'update'];

function Preview({ placement }: { placement: 'screen' | 'panel' }) {
  const search = new URLSearchParams(useRouterState({ select: (s) => s.location.searchStr }));
  const raw = search.get('kind');
  const kind = KINDS.find((k) => k === raw) ?? 'notFound';
  const [h, m] = (search.get('until') ?? '15:30').split(':').map(Number);
  const until = new Date();
  until.setHours(h ?? 15, m ?? 30, 0, 0);
  return (
    <ErrorScreen
      key={search.toString()}
      kind={kind}
      placement={placement}
      entity={search.get('entity') === 'incident' ? 'incident' : 'page'}
      retryAfter={20}
      until={until}
      onRetry={() => undefined}
      {...(search.get('reset') === '1' ? { requestNewTo: '/forgot-password' } : {})}
    />
  );
}

export function PanelPreview() {
  return <Preview placement="panel" />;
}

export function ScreenPreview() {
  return <Preview placement="screen" />;
}

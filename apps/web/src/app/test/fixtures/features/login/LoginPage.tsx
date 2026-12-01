import { useRouter, useRouterState } from '@tanstack/react-router';
import { safeNextPath } from '../../../../router/guards';
import { useSessionActions } from '../../../../session/actions';
import { messages } from './feature';

/** The sign-in page as a feature writes it: after the (fake) request succeeded, tell the panel and go to the return address. */
export default function LoginPage() {
  const t = messages.useT();
  const actions = useSessionActions();
  const router = useRouter();
  const search = useRouterState({ select: (s) => s.location.searchStr });
  return (
    <>
      <h1>{t('title')}</h1>
      <button
        type="button"
        onClick={() => {
          void actions.signedIn().then(() => {
            const next = safeNextPath(new URLSearchParams(search).get('next'), window.location.origin);
            void router.navigate({ href: next ?? '/incidents' });
          });
        }}
      >
        {t('signIn')}
      </button>
    </>
  );
}

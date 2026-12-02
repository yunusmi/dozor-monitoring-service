import { useSessionActions } from '../../../../session/actions';
import { messages } from './feature';

export default function ReportsPage() {
  const t = messages.useT();
  const actions = useSessionActions();
  return (
    <>
      <h1>{t('title')}</h1>
      <button type="button" onClick={() => { actions.signedOut(); }}>{t('signOut')}</button>
    </>
  );
}

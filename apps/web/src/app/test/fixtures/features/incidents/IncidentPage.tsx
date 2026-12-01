import { useRouterState } from '@tanstack/react-router';
import { useState } from 'react';
import { messages } from './feature';

/** An entity page with local state: what a switch of company or environment must not leave on screen. */
export default function IncidentPage() {
  const t = messages.useT();
  const incidentId = useRouterState({ select: (s) => s.location.pathname.split('/')[2] ?? '' });
  const [note, setNote] = useState('');
  return (
    <>
      <h1>{t('one')}</h1>
      <p data-testid="entity">{incidentId}</p>
      <label>
        {t('field')}
        <input value={note} onChange={(e) => { setNote(e.target.value); }} />
      </label>
    </>
  );
}

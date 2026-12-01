import { useState } from 'react';
import { IncidentActions } from '../../../../shell/BottomSlot';
import { messages } from './feature';

function Counter() {
  const [n, setN] = useState(0);
  return <button type="button" onClick={() => { setN(n + 1); }}>{`Счётчик ${n}`}</button>;
}

export default function IncidentsPage() {
  const t = messages.useT();
  return (
    <>
      <h1>{t('title')}</h1>
      <IncidentActions>
        <button type="button">Статус</button>
        <Counter />
      </IncidentActions>
    </>
  );
}

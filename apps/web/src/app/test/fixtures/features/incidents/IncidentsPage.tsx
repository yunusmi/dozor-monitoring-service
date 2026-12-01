import { IncidentActions } from '../../../../shell/BottomSlot';
import { messages } from './feature';

export default function IncidentsPage() {
  const t = messages.useT();
  return (
    <>
      <h1>{t('title')}</h1>
      <IncidentActions>
        <button type="button">Статус</button>
        <button type="button">Решено</button>
      </IncidentActions>
    </>
  );
}

import { Button } from '@dozor/ui/button';
import { Card } from '@dozor/ui/card';
import { useNavigate } from '@tanstack/react-router';
import { messages } from './messages';
import { PageHead } from './parts';

/** The curl example of the mockup: text only, a placeholder instead of a token (a real token is shown once, on creation). */
const DEPLOY_SNIPPET = [
  'curl -X POST "$DOZOR_URL/api/v1/deploys" \\',
  '  -H "Authorization: Bearer $DOZOR_CI_TOKEN" \\',
  '  -H "Idempotency-Key: $(uuidgen)" \\',
  '  -H "Content-Type: application/json" \\',
  '  -d \'{"service":"gateway","env":"production","version":"1.4.2","deployed_by":"ci"}\'',
].join('\n');

/**
 * G4: a link to the environments (features/environments) and the deploy annotations. The switches Prometheus, Grafana,
 * OpenTelemetry, GitHub and the alert history field had nothing behind them and were removed (T-509, Q-122 closed).
 */
export function IntegrationsView() {
  const t = messages.useT();
  const navigate = useNavigate();
  return (
    <div className="al-page">
      <PageHead title={t('intTitle')} lead={t('intLead')} />

      <Card kicker={t('kEnvironments')} className="al-card">
        <p className="al-quiet">{t('envText')}</p>
        <div><Button variant="secondary" onClick={() => { void navigate({ to: '/settings/environments' }); }}>{t('toEnvironments')}</Button></div>
      </Card>

      <Card kicker={t('kDeploys')} className="al-card">
        <p className="al-quiet">{t('deployText')}</p>
        <pre className="al-code" tabIndex={0} aria-label={t('deployCodeLabel')}>{DEPLOY_SNIPPET}</pre>
        <p className="al-quiet">{t('deployNote')}</p>
      </Card>
    </div>
  );
}

export default IntegrationsView;

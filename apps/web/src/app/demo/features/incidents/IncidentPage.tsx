import { Button } from '@dozor/ui/button';
import { Card } from '@dozor/ui/card';
import { CodeBlock } from '@dozor/ui/code-block';
import { Tag } from '@dozor/ui/tag';
import { Timeline, TimelineRow } from '@dozor/ui/timeline-row';
import { Link } from '@tanstack/react-router';
import { useFormat } from '../../../i18n/context';
import { IncidentActions } from '../../../shell/BottomSlot';
import { DEMO_INCIDENT } from '../../data';
import '../../demo.css';
import { messages } from './feature';

export default function IncidentPage() {
  const t = messages.useT();
  const f = useFormat();
  return (
    <div className="demo-stack">
      <div className="demo-head">
        <Link to="/incidents" className="demo-back">{t('back')} / {DEMO_INCIDENT.id}</Link>
        <div className="demo-head-actions">
          <IncidentActions>
            <Button variant="ghost">{t('updateStatus')}</Button>
            <Button variant="secondary">{t('escalate')}</Button>
            <Button variant="primary">{t('resolve')}</Button>
          </IncidentActions>
        </div>
      </div>
      <div className="demo-incident">
        <div>
          <div className="demo-tags">
            <Tag variant="outline">{t('critical')}</Tag>
            <Tag variant="accent">{t('confirmed')}</Tag>
            <Tag variant="neutral">{t('age')}</Tag>
            <Tag variant="accent">{t('youLead')}</Tag>
          </div>
          <h1 className="demo-title">{t('heading')}</h1>
          <p className="demo-summary">{t('summary')}</p>
          <h2 className="demo-h2">{t('timeline')}</h2>
          <Timeline>
            {DEMO_INCIDENT.events.map((e) => (
              <TimelineRow
                key={e.key}
                time={f.time(e.at)}
                dateTime={e.at}
                tone={e.tone}
                title={t(`ev_${e.key}`)}
                detail={t(`ev_${e.key}_d`)}
              />
            ))}
          </Timeline>
        </div>
        <div className="demo-side">
          <Card kicker={t('lastError')} titleLevel={3}>
            <CodeBlock code={DEMO_INCIDENT.lastError} label={t('errorLabel')} copyLabel={t('copy')} copiedLabel={t('copied')} />
          </Card>
          <Card kicker={t('policy')} titleLevel={3}>
            <ol className="demo-policy">
              <li>{t('level1')}</li>
              <li>{t('level2')}</li>
              <li>{t('level3')}</li>
            </ol>
          </Card>
        </div>
      </div>
    </div>
  );
}

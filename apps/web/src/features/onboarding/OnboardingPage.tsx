import { Banner } from '@dozor/ui/banner';
import { Button } from '@dozor/ui/button';
import { Eye } from '@phosphor-icons/react/dist/ssr/Eye';
import { useNavigate } from '@tanstack/react-router';
import { useState } from 'react';
import { useSession, useSessionActions } from '../../app/public';
import type { AlertingSource } from '../alerting/source';
import { useAlertingSource } from '../alerting/useSource';
import { AgentStep } from './AgentStep';
import { CompanyStep } from './CompanyStep';
import type { DiscoveryTiming } from './DiscoveredCard';
import { messages } from './messages';
import { NotifyStep } from './NotifyStep';
import { PRODUCTION_KEY } from './contract';
import { STEPS_TOTAL } from './rules';
import { ServicesStep } from './ServicesStep';
import type { OnboardingSource } from './source';
import { useOnboardingSource } from './useSource';
import './onboarding.css';

type Step = 1 | 2 | 3 | 4;

function Progress({ step }: { step: Step }) {
  const t = messages.useT();
  return (
    <div className="ob-top">
      <Eye size={20} weight="fill" aria-hidden="true" className="ob-logo" />
      <div className="ob-bars" role="progressbar" aria-label={t('progressLabel')} aria-valuemin={1} aria-valuemax={STEPS_TOTAL} aria-valuenow={step}>
        {Array.from({ length: STEPS_TOTAL }, (_, i) => <span key={i} className={i < step ? 'ob-bar ob-bar-on' : 'ob-bar'} />)}
      </div>
      <span className="ob-count dz-text-muted">{t('stepOf', { step, total: STEPS_TOTAL })}</span>
    </div>
  );
}

/**
 * The wizard: company (O2), services (O3), agent (O4), notifications (step 4 of 4). It works on a fresh account (no company yet) and on
 * one that already has a company (starts at the services). `channels` is the channels API of the notification settings (alerting).
 */
export function OnboardingView({
  source,
  channels,
  pollMs,
  maxWaitMs,
  rateLimitWaitMs,
  discovery,
}: {
  source: OnboardingSource;
  channels: AlertingSource;
  pollMs?: number;
  maxWaitMs?: number;
  /** The wait of a probe refused with 429 before it is asked again (tests make it short). */
  rateLimitWaitMs?: number;
  /** How the discovery card of O4 asks again while the agent has reported nothing (tests make it short). */
  discovery?: DiscoveryTiming;
}) {
  const t = messages.useT();
  const { company } = useSession();
  const actions = useSessionActions();
  const navigate = useNavigate();
  const [step, setStep] = useState<Step>(company === null ? 1 : 2);
  const environments = company?.environments ?? [];
  const production = environments.find((e) => e.key === PRODUCTION_KEY) ?? null;
  const finish = (): void => { void navigate({ to: '/' }); };

  let body;
  if (step === 1) {
    body = <CompanyStep source={source} onDone={() => { setStep(2); }} />;
  } else if (company === null) {
    // the company was created but the session did not learn about it yet
    body = (
      <Banner tone="problem" announce="assertive" title={t('sessionFailed')} action={<Button variant="secondary" onClick={() => { void actions.refresh(); }}>{t('reload')}</Button>} />
    );
  } else if (step === 2) {
    body = <ServicesStep source={source} productionId={production?.id ?? null} onDone={() => { setStep(3); }} onSkip={() => { setStep(3); }} {...(rateLimitWaitMs === undefined ? {} : { rateLimitWaitMs })} />;
  } else if (step === 3) {
    body = <AgentStep source={source} envs={environments} onNext={() => { setStep(4); }} {...(pollMs === undefined ? {} : { pollMs })} {...(maxWaitMs === undefined ? {} : { maxWaitMs })} {...(discovery === undefined ? {} : { discovery })} />;
  } else {
    body = <NotifyStep channels={channels} onFinish={finish} />;
  }

  return (
    <div className="ob-page">
      <Progress step={step} />
      {body}
    </div>
  );
}

export default function OnboardingPage() {
  const t = messages.useT();
  const source = useOnboardingSource();
  const channels = useAlertingSource();
  if (source === null || channels === null) return <p role="status" aria-busy="true" className="ob-page dz-text-muted">{t('sourceLoading')}</p>;
  return <OnboardingView source={source} channels={channels} />;
}

import { Banner } from '@dozor/ui/banner';
import { Button } from '@dozor/ui/button';
import { Eye } from '@phosphor-icons/react/dist/ssr/Eye';
import { useNavigate } from '@tanstack/react-router';
import { useState } from 'react';
import { useSession, useSessionActions } from '../../app/public';
import { AgentStep } from './AgentStep';
import { CompanyStep } from './CompanyStep';
import { messages } from './messages';
import { PRODUCTION_KEY } from './contract';
import { STEPS_TOTAL } from './rules';
import { ServicesStep } from './ServicesStep';
import type { OnboardingSource } from './source';
import { useOnboardingSource } from './useSource';
import './onboarding.css';

type Step = 1 | 2 | 3;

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

/** The wizard O2-O4. It works on a fresh account (no company yet) and on one that already has a company (starts at the services). */
export function OnboardingView({ source, pollMs, maxWaitMs }: { source: OnboardingSource; pollMs?: number; maxWaitMs?: number }) {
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
    body = <ServicesStep source={source} productionId={production?.id ?? null} onDone={() => { setStep(3); }} onSkip={() => { setStep(3); }} />;
  } else {
    body = <AgentStep source={source} envs={environments} onFinish={finish} {...(pollMs === undefined ? {} : { pollMs })} {...(maxWaitMs === undefined ? {} : { maxWaitMs })} />;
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
  if (source === null) return <p role="status" aria-busy="true" className="ob-page dz-text-muted">{t('sourceLoading')}</p>;
  return <OnboardingView source={source} />;
}

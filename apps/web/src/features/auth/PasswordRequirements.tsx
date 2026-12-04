import { PasswordMeter } from '@dozor/ui/password-meter';
import { CheckCircle } from '@phosphor-icons/react/dist/ssr/CheckCircle';
import { Circle } from '@phosphor-icons/react/dist/ssr/Circle';
import { messages } from './messages';
import { PASSWORD_MIN_LENGTH, isPasswordNotEmail, scorePassword, strengthLabelKey } from './validation';

export interface PasswordRequirementsProps {
  readonly password: string;
  readonly email?: string;
  readonly showChecklist?: boolean;
  readonly serverLeaked?: boolean;
  /** The server has checked the password against leaks (only the server can). Until then the item is never ticked. */
  readonly leakedChecked?: boolean;
}

export function PasswordRequirements({ password, email = '', showChecklist = false, serverLeaked = false, leakedChecked = false }: PasswordRequirementsProps) {
  const t = messages.useT();
  const score = scorePassword(password, email);
  const longEnough = password.length >= PASSWORD_MIN_LENGTH;
  const notEmail = password.length > 0 && isPasswordNotEmail(password, email);
  const notLeakedOk = leakedChecked && password.length > 0 && !serverLeaked;

  return (
    <>
      <PasswordMeter score={score} label={t('passwordMeterLabel')} valueText={t(strengthLabelKey(score))} />
      {showChecklist && (
        <ul className="auth-rules">
          <li className={longEnough ? 'auth-rule auth-rule-ok' : 'auth-rule'}>
            {longEnough
              ? <CheckCircle size={15} className="auth-rule-icon-ok" aria-hidden="true" />
              : <Circle size={15} className="auth-rule-icon-idle" aria-hidden="true" />}
            <span>{t('ruleLength')}</span>
          </li>
          <li className={notLeakedOk ? 'auth-rule auth-rule-ok' : 'auth-rule'}>
            {notLeakedOk
              ? <CheckCircle size={15} className="auth-rule-icon-ok" aria-hidden="true" />
              : <Circle size={15} className="auth-rule-icon-idle" aria-hidden="true" />}
            <span>{t('ruleNotLeaked')}</span>
          </li>
          <li className={notEmail ? 'auth-rule auth-rule-ok' : 'auth-rule'}>
            {notEmail
              ? <CheckCircle size={15} className="auth-rule-icon-ok" aria-hidden="true" />
              : <Circle size={15} className="auth-rule-icon-idle" aria-hidden="true" />}
            <span>{t('ruleNotEmail')}</span>
          </li>
        </ul>
      )}
    </>
  );
}

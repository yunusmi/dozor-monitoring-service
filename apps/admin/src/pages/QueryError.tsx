import { WarningCircle } from '@phosphor-icons/react/dist/ssr/WarningCircle';
import { Banner } from '@dozor/ui/banner';
import { Button } from '@dozor/ui/button';
import { errorCode } from '../api/queries';
import type { MessageKey } from '../i18n/messages';
import { useI18n } from '../i18n/I18n';

const BY_CODE: Readonly<Record<ReturnType<typeof errorCode>, MessageKey>> = {
  unavailable: 'common.error.unavailable',
  invalid_response: 'common.error.invalid_response',
  invalid_request: 'common.error.invalid_request',
  invalid_state: 'common.error.invalid_state',
  conflict: 'common.error.conflict',
  rate_limited: 'common.error.rate_limited',
  not_found: 'common.error.not_found',
  unauthenticated: 'common.error.unauthenticated',
};

export function QueryError({ error, onRetry }: { error: unknown; onRetry: () => void }) {
  const { t } = useI18n();
  return (
    <Banner
      tone="problem"
      announce="assertive"
      icon={<WarningCircle size={18} />}
      title={t('common.error.title')}
      action={<Button onClick={onRetry}>{t('common.retry')}</Button>}
    >
      {t(BY_CODE[errorCode(error)])}
    </Banner>
  );
}

export function Loading() {
  const { t } = useI18n();
  return (
    <p role="status" className="adm-muted">
      {t('common.loading')}
    </p>
  );
}

import { isMessageKey } from '../i18n/messages';
import { useI18n } from '../i18n/I18n';

/** Prefixes of the keys that exist for data values (names, codes, channels); a value without a key is shown as it is, never blank. */
export type LabelPrefix = 'health.component.' | 'health.code.' | 'channel.' | 'delivery.status.' | 'companies.region.';

export function useLabel(): (prefix: LabelPrefix, key: string) => string {
  const { t } = useI18n();
  return (prefix, key) => {
    const full = `${prefix}${key}`;
    return isMessageKey(full) ? t(full) : key;
  };
}

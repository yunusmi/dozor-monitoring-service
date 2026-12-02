import { useCallback } from 'react';
import { useRegistry } from '../services';
import { useI18n } from './context';
import { MissingTranslationError, type MessageParams, type MessageRef } from './messages';

/** Translates a MessageRef of the feature contract (page title, navigation label, command) in the current language. */
export function useRefT(): (ref: MessageRef, params?: MessageParams) => string {
  const registry = useRegistry();
  const i18n = useI18n();
  return useCallback(
    (ref, params) => {
      const bundle = registry.bundles.get(ref.ns);
      if (bundle === undefined) throw new MissingTranslationError(ref.ns, ref.key, i18n.locale);
      return i18n.translate(bundle, ref.key, params);
    },
    [registry, i18n],
  );
}

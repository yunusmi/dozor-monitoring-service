import { createContext, useContext } from 'react';
import type { Formatters } from './format';
import type { Locale, MessageBundle, MessageParams } from './messages';

export interface I18nValue {
  readonly locale: Locale;
  readonly setLocale: (locale: Locale) => void;
  translate(bundle: MessageBundle, key: string, params?: MessageParams): string;
  readonly format: Formatters;
}

export const I18nContext = createContext<I18nValue | null>(null);

export function useI18n(): I18nValue {
  const value = useContext(I18nContext);
  if (value === null) throw new Error('useI18n needs <I18nProvider>');
  return value;
}

/** Dates and numbers in the current language and time zone (Intl). */
export function useFormat(): Formatters {
  return useI18n().format;
}

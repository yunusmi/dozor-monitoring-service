import { useCallback, useEffect, useMemo, useState, type ReactNode } from 'react';
import { reportError } from '../report';
import { I18nContext, type I18nValue } from './context';
import { createFormatters, type TimeZonePolicy, resolveTimeZone } from './format';
import { DEFAULT_LOCALE, MissingTranslationError, isLocale, translate, type Locale, type MessageBundle, type MessageParams } from './messages';

export const LOCALE_STORAGE_KEY = 'dozor.locale';

function readStoredLocale(): Locale | null {
  try {
    const stored = localStorage.getItem(LOCALE_STORAGE_KEY);
    return isLocale(stored) ? stored : null;
  } catch {
    return null;
  }
}

export interface I18nProviderProps {
  children: ReactNode;
  /** Language of the profile (`/me`), used when the browser has no stored choice. Default ru. */
  profileLocale?: string | undefined;
  profileTimeZone?: string | undefined;
  companyTimeZone?: string | undefined;
  /** No default: an open product question, see resolveTimeZone. */
  timeZonePolicy: TimeZonePolicy;
  /**
   * strict: a missing key throws (dev, tests). Not strict: the key is shown and the problem is reported once.
   * No default: the caller passes `import.meta.env.DEV` or true in tests.
   */
  strict: boolean;
  /** Overrides everything else (tests, previews). */
  initialLocale?: Locale;
}

export function I18nProvider({ children, profileLocale, profileTimeZone, companyTimeZone, timeZonePolicy, strict, initialLocale }: I18nProviderProps) {
  const [chosen, setChosen] = useState<Locale | null>(() => initialLocale ?? readStoredLocale());
  const locale: Locale = chosen ?? (isLocale(profileLocale) ? profileLocale : DEFAULT_LOCALE);

  useEffect(() => {
    document.documentElement.lang = locale;
  }, [locale]);

  const setLocale = useCallback((next: Locale) => {
    setChosen(next);
    try {
      localStorage.setItem(LOCALE_STORAGE_KEY, next);
    } catch {
      // private mode: the choice lives for this page only
    }
  }, []);

  const timeZone = resolveTimeZone(timeZonePolicy, profileTimeZone, companyTimeZone);
  const format = useMemo(() => createFormatters(locale, timeZone), [locale, timeZone]);

  const value = useMemo<I18nValue>(() => {
    const reported = new Set<string>();
    return {
      locale,
      setLocale,
      format,
      translate(bundle: MessageBundle, key: string, params?: MessageParams): string {
        try {
          return translate(bundle, locale, key, params);
        } catch (error) {
          if (strict) throw error;
          const id = `${locale}:${bundle.ns}.${key}`;
          if (!reported.has(id)) {
            reported.add(id);
            reportError(error);
          }
          return error instanceof MissingTranslationError ? `${bundle.ns}.${key}` : key;
        }
      },
    };
  }, [locale, setLocale, format, strict]);

  return <I18nContext value={value}>{children}</I18nContext>;
}

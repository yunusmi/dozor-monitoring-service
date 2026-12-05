import { en } from './en';
import { ru, type MessageKey } from './ru';

export type Locale = 'ru' | 'en';
export const LOCALES: readonly Locale[] = ['ru', 'en'];
export const DEFAULT_LOCALE: Locale = 'ru';
export type { MessageKey };

const dictionaries: Record<Locale, Record<MessageKey, string>> = { ru, en };

/** BCP 47 tag for Intl formatting. */
export const INTL_LOCALE: Record<Locale, string> = { ru: 'ru-RU', en: 'en-US' };

/** The message of a key; `{name}` placeholders are replaced by `vars` (a missing variable stays visible as `{name}`). */
export function t(locale: Locale, key: MessageKey, vars: Readonly<Record<string, string | number>> = {}): string {
  return dictionaries[locale][key].replace(/\{(\w+)\}/g, (whole, name: string) => {
    const value = vars[name];
    return value === undefined ? whole : String(value);
  });
}

/** "3 дня" / "3 days": the plural form of the locale (Intl.PluralRules), keys `plural.day.<category>`. */
export function plural(locale: Locale, noun: 'day', n: number): string {
  const category = new Intl.PluralRules(INTL_LOCALE[locale]).select(n);
  const form = category === 'one' || category === 'few' || category === 'many' ? category : 'other';
  return t(locale, `plural.${noun}.${form}`, { n });
}

export function otherLocale(locale: Locale): Locale {
  return locale === 'ru' ? 'en' : 'ru';
}

export function allMessages(locale: Locale): Record<MessageKey, string> {
  return dictionaries[locale];
}

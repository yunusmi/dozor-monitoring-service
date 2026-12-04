import { en } from './en';
import { ru, type MessageKey } from './ru';

export type Locale = 'ru' | 'en';
export const LOCALES: readonly Locale[] = ['ru', 'en'];
export const DEFAULT_LOCALE: Locale = 'ru';
export type { MessageKey };

const dictionaries: Record<Locale, Record<MessageKey, string>> = { ru, en };

export function t(locale: Locale, key: MessageKey): string {
  return dictionaries[locale][key];
}

export function otherLocale(locale: Locale): Locale {
  return locale === 'ru' ? 'en' : 'ru';
}

/** Site path of a page in a locale: Russian is at the root, English under /en. `path` starts with "/". */
export function localePath(locale: Locale, path: string): string {
  if (!path.startsWith('/')) throw new Error(`localePath expects a path starting with "/", got "${path}"`);
  if (locale === DEFAULT_LOCALE) return path;
  return path === '/' ? '/en/' : `/en${path}`;
}

export function allMessages(locale: Locale): Record<MessageKey, string> {
  return dictionaries[locale];
}

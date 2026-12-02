// Own small i18n. A feature declares its strings once, per namespace, for both languages:
//
//   export const messages = defineMessages('incidents', {
//     ru: { title: 'Инциденты', open: { one: '{count} открытый', few: '{count} открытых', many: '{count} открытых', other: '{count} открытых' } },
//     en: { title: 'Incidents', open: { one: '{count} open', other: '{count} open' } },
//   });
//   const t = messages.useT();   t('title');   t('open', { count: 3 });
//
// Keys are typed (a typo is a compile error, `en` must have exactly the keys of `ru`); the same is checked at runtime by
// validateBundle(), which the feature registry runs, so that a feature with a missing translation fails loudly in dev and in tests.
import { useContext } from 'react';
import { I18nContext } from './context';

export const LOCALES = ['ru', 'en'] as const;
export type Locale = (typeof LOCALES)[number];
export const DEFAULT_LOCALE: Locale = 'ru';

export function isLocale(value: unknown): value is Locale {
  return typeof value === 'string' && (LOCALES as readonly string[]).includes(value);
}

export const PLURAL_CATEGORIES = ['zero', 'one', 'two', 'few', 'many', 'other'] as const;
export type PluralCategory = (typeof PLURAL_CATEGORIES)[number];
export type PluralForms = { readonly other: string } & { readonly [C in Exclude<PluralCategory, 'other'>]?: string };
export type Message = string | PluralForms;
export type Messages = Readonly<Record<string, Message>>;
export type MessageParams = Readonly<Record<string, string | number>>;

export class MissingTranslationError extends Error {
  constructor(readonly ns: string, readonly key: string, readonly locale: Locale) {
    super(`missing translation ${locale}:${ns}.${key}`);
    this.name = 'MissingTranslationError';
  }
}

export class InvalidMessagesError extends Error {
  constructor(readonly ns: string, readonly problems: readonly string[]) {
    super(`invalid messages of "${ns}": ${problems.join('; ')}`);
    this.name = 'InvalidMessagesError';
  }
}

/** Plural categories a language must provide (CLDR): the cardinal categories of integers, plus `other`. */
const REQUIRED_PLURALS: Readonly<Record<Locale, readonly PluralCategory[]>> = {
  ru: ['one', 'few', 'many', 'other'],
  en: ['one', 'other'],
};

const PLACEHOLDER = /\{([A-Za-z_][A-Za-z0-9_]*)\}/g;

function placeholdersOf(text: string): string[] {
  return [...text.matchAll(PLACEHOLDER)].flatMap((m) => (m[1] === undefined ? [] : [m[1]]));
}

function placeholdersOfMessage(message: Message): Set<string> {
  const texts = typeof message === 'string' ? [message] : Object.values(message);
  return new Set(texts.flatMap((t) => placeholdersOf(t)));
}

function isMessage(value: unknown): value is Message {
  if (typeof value === 'string') return true;
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return false;
  return 'other' in value && Object.values(value).every((v) => typeof v === 'string');
}

function isPluralForms(message: Message): message is PluralForms {
  return typeof message !== 'string';
}

export interface MessageBundle<K extends string = string> {
  readonly ns: string;
  readonly ru: Readonly<Record<K, Message>>;
  readonly en: Readonly<Record<K, Message>>;
}

/** All problems of a bundle: keys differing between ru and en, empty text, wrong plural categories, placeholders that differ. */
export function validateBundle(bundle: MessageBundle): string[] {
  const problems: string[] = [];
  if (!/^[a-z][a-z0-9-]*$/.test(bundle.ns)) problems.push(`namespace "${bundle.ns}" must be kebab-case`);
  const ruKeys = new Set(Object.keys(bundle.ru));
  const enKeys = new Set(Object.keys(bundle.en));
  for (const k of ruKeys) if (!enKeys.has(k)) problems.push(`"${k}" has no en translation`);
  for (const k of enKeys) if (!ruKeys.has(k)) problems.push(`"${k}" has no ru translation`);
  const broken = new Set<string>();
  for (const locale of LOCALES) {
    for (const [key, message] of Object.entries<unknown>(bundle[locale])) {
      const where = `${locale}:${key}`;
      if (!isMessage(message)) {
        // undefined, null, a number, an object without "other": one bad value must be a finding, never a crash of the whole app
        problems.push(`${where}: must be a text or a plural object of texts`);
        broken.add(key);
      } else if (isPluralForms(message)) {
        const forms = Object.keys(message);
        for (const form of forms) if (!(PLURAL_CATEGORIES as readonly string[]).includes(form)) problems.push(`${where}: unknown plural form "${form}"`);
        for (const need of REQUIRED_PLURALS[locale]) if (!forms.includes(need)) problems.push(`${where}: plural form "${need}" is required`);
        if (!placeholdersOfMessage(message).has('count')) problems.push(`${where}: a plural message must use {count}`);
        if (Object.values(message).some((t) => t.trim() === '')) problems.push(`${where}: empty plural form`);
      } else if (message.trim() === '') {
        problems.push(`${where}: empty text`);
      }
    }
  }
  for (const key of ruKeys) {
    const ru = bundle.ru[key];
    const en = bundle.en[key];
    if (ru === undefined || en === undefined || broken.has(key)) continue;
    const a = [...placeholdersOfMessage(ru)].sort().join(',');
    const b = [...placeholdersOfMessage(en)].sort().join(',');
    if (a !== b) problems.push(`"${key}": placeholders differ between ru {${a}} and en {${b}}`);
  }
  return problems;
}

/** Resolves one message. Throws MissingTranslationError for an unknown key (the caller decides how loud to be). */
export function translate(bundle: MessageBundle, locale: Locale, key: string, params?: MessageParams): string {
  const message = bundle[locale][key];
  if (message === undefined) throw new MissingTranslationError(bundle.ns, key, locale);
  let template: string;
  if (typeof message === 'string') {
    template = message;
  } else {
    const count = params?.['count'];
    if (typeof count !== 'number' || !Number.isFinite(count)) {
      throw new TypeError(`plural message ${bundle.ns}.${key} needs a finite numeric "count"`);
    }
    const category = new Intl.PluralRules(locale).select(count);
    template = message[category] ?? message.other;
  }
  return template.replace(PLACEHOLDER, (whole, name: string) => {
    const value = params?.[name];
    if (value === undefined) throw new TypeError(`message ${bundle.ns}.${key} needs the parameter "${name}"`);
    return typeof value === 'number' ? new Intl.NumberFormat(locale).format(value) : value;
  });
}

/** Reference to a message of some namespace: build it with `messages.ref('title')` (typed key). */
export interface MessageRef {
  readonly ns: string;
  readonly key: string;
}

export type Translator<K extends string> = (key: K, params?: MessageParams) => string;

export interface DefinedMessages<K extends string> extends MessageBundle<K> {
  /** Hook: the translator of the current language. In dev and tests a missing key throws; in production it shows the key. */
  useT(): Translator<K>;
  /** Typed reference to a message, for page titles, navigation labels and commands of the feature contract. */
  ref(key: K): MessageRef;
}

export function defineMessages<const R extends Messages>(
  ns: string,
  bundle: { readonly ru: R; readonly en: { readonly [K in keyof R]: Message } },
): DefinedMessages<Extract<keyof R, string>> {
  const defined: MessageBundle<Extract<keyof R, string>> = { ns, ru: bundle.ru, en: bundle.en };
  return {
    ...defined,
    ref: (key) => ({ ns, key }),
    useT() {
      const ctx = useContext(I18nContext);
      if (ctx === null) throw new Error('useT needs <I18nProvider>');
      return (key, params) => ctx.translate(defined, key, params);
    },
  };
}

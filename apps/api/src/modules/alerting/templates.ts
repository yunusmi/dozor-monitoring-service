// The answer of GET /templates/{event}/{channel} (N5, T-334). A saved template is answered as stored. A template the company never
// saved is the default of core (notify/builtin.ts: the same words the worker sends as its built-in text) in the language of the
// caller, with `updated_at` null ("never saved"); an event or channel without a default (digest, webhook) answers an empty body.
import { defaultTemplate, type TextLocale, textLocaleOf } from '@dozor/core/notify';
import type { Tenant, TemplateRecord } from './store.ts';

export interface TemplateAnswer {
  readonly event: string;
  readonly channel: string;
  readonly body: string;
  readonly updated_at: string | null;
}

export function templateAnswer(event: string, channel: string, stored: TemplateRecord | null, locale: TextLocale): TemplateAnswer {
  if (stored !== null) return { event, channel, body: stored.body, updated_at: stored.updatedAt.toISOString() };
  return { event, channel, body: defaultTemplate(event, channel, locale) ?? '', updated_at: null };
}

/**
 * users.locale of the caller (DECISIONS T-264: the person, not the company, decides the language), read in the transaction of the
 * request. A missing row or value gives Russian, the default language, like the worker.
 */
export async function callerLocale(t: Tenant, userId: string): Promise<TextLocale> {
  const user = await t.models.User.findOne({ where: { id: userId }, attributes: ['locale'], transaction: t.transaction });
  return textLocaleOf(user?.locale);
}

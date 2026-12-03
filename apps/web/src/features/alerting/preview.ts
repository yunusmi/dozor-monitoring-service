// N5 preview. The renderer is the pure one of @dozor/core (notify/template.ts): this file only chooses the sample data and the limits.
// The result is a STRING that the screen shows as text (a React text node inside <pre>): no markup is ever written into the page by this feature.
import {
  MAX_TEMPLATE_SOURCE_LENGTH,
  N5_VARIABLES,
  TELEGRAM_MAX_LENGTH,
  renderTemplate,
  validateTemplate,
  type TemplateChannel,
  type TemplateContext,
  type TemplateError,
} from '@dozor/core/notify';
import { MAX_TEMPLATE_LENGTH } from './contract';

export { N5_VARIABLES, MAX_TEMPLATE_LENGTH };
export const TEMPLATE_CHANNELS: readonly TemplateChannel[] = ['telegram', 'email', 'push'];

/**
 * ASSUMPTION: the product has not fixed the limits of email and push (see RenderOptions in core). Email: 20 000 bytes of body; push:
 * 4096 bytes of the JSON payload (the APNs ceiling). Telegram: the limit of Telegram. One value of a variable is cut at 300 characters.
 */
export const PREVIEW_LIMIT: Readonly<Record<TemplateChannel, number>> = { telegram: TELEGRAM_MAX_LENGTH, email: 20_000, push: 4096 };
export const PREVIEW_MAX_VALUE = 300;

/** Sample data of the preview: invented, never real. Values are data: `check.error` carries markup on purpose, to show it is escaped. */
export const SAMPLE_CONTEXT: TemplateContext = {
  'env.name': 'production',
  'service.name': 'gateway',
  'check.title': '/push-api/health',
  'check.error': 'HTTP 503 <upstream timeout>',
  'incident.id': 'INC-1042',
  'incident.started_at': Date.UTC(2026, 11, 3, 0, 12), // epoch ms: the time filters take a number
  'incident.regions': '3',
  cause: 'FCM quota',
  'oncall.telegram': '@anya_k',
  'deploy.version': '1.4.2',
};

export type PreviewState =
  | { readonly kind: 'empty' }
  | { readonly kind: 'invalid'; readonly errors: readonly TemplateError[] }
  | { readonly kind: 'ok'; readonly text: string; readonly truncated: boolean; readonly problems: readonly TemplateError[] };

/** What the editor knows about a body before saving: the contract's size bound and core's strict check. */
export function checkBody(body: string, channel: TemplateChannel): readonly TemplateError[] {
  if (body.length > MAX_TEMPLATE_LENGTH) return [{ code: 'template.too_long', index: MAX_TEMPLATE_LENGTH }];
  return validateTemplate(body, { channel });
}

export function buildPreview(
  body: string,
  channel: TemplateChannel,
  timeZone: string,
  context: TemplateContext = SAMPLE_CONTEXT,
): PreviewState {
  if (body.trim() === '') return { kind: 'empty' };
  // a body over core's own source bound is never handed to the renderer
  if (body.length > MAX_TEMPLATE_SOURCE_LENGTH) return { kind: 'invalid', errors: [{ code: 'template.too_long', index: MAX_TEMPLATE_SOURCE_LENGTH }] };
  const result = renderTemplate(body, context, { channel, timeZone, limit: PREVIEW_LIMIT[channel], maxValueLength: PREVIEW_MAX_VALUE });
  return result.ok ? { kind: 'ok', text: result.text, truncated: result.truncated, problems: result.problems } : { kind: 'invalid', errors: result.errors };
}

/** Insert `{{name}}` at the caret (or replace the selection); the bound of the contract is kept by the caller's check. */
export function insertVariable(body: string, name: string, start: number, end: number): { body: string; caret: number } {
  const s = Math.max(0, Math.min(start, body.length));
  const e = Math.max(s, Math.min(end, body.length));
  const tag = `{{${name}}}`;
  return { body: body.slice(0, s) + tag + body.slice(e), caret: s + tag.length };
}

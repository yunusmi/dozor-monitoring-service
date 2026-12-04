import { z } from 'zod';
import { ChannelType, NONE, NotificationEvent, Timestamp, USER, defineEndpoint, text } from '../common/index.ts';

export const MAX_TEMPLATE_LENGTH = 4000;
export const TemplateParams = z.strictObject({ event: NotificationEvent, channel: ChannelType });
export const PutTemplateRequest = z.strictObject({ body: text(MAX_TEMPLATE_LENGTH, 1) });
export const Template = z.object({
  event: NotificationEvent,
  channel: ChannelType,
  body: text(MAX_TEMPLATE_LENGTH),
  updated_at: Timestamp.nullable(),
});

/** Message template of an event for a channel type */
export const templatesGet = defineEndpoint({ ...NONE, id: 'templates.get', action: 'view', method: 'GET', path: '/api/v1/templates/{event}/{channel}', auth: USER, params: TemplateParams, response: Template, summary: 'Message template of an event for a channel type' });

/** Replace a message template */
// minRole 'admin' of this endpoint is provisional: a product question for the owner (Q-54), not decided here.
export const templatesPut = defineEndpoint({ ...NONE, id: 'templates.put', action: 'integrations.manage', minRole: 'admin', method: 'PUT', path: '/api/v1/templates/{event}/{channel}', auth: USER, params: TemplateParams, body: PutTemplateRequest, response: Template, summary: 'Replace a message template' });

export const endpoints = [templatesGet, templatesPut] as const;

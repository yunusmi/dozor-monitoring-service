// Payloads of the outbox rows of kind `status_email` (T-271): mail to the confirmed subscribers of a public status page.
//
//   source status_update  written by the API in the transaction that publishes an update (status/updates.ts of the API): fan-out
//   source delivery       one mail to one subscriber, written by the fan-out of an update or by the maintenance sweep (sweep.ts)
//
// Payloads hold ids only: the address, the page, the text of the update and the window are read when the mail is sent, so a subscriber
// who stopped or a window that moved meanwhile gets nothing. A row that does not match its schema fails at once (never retried, never
// logged). No payload is ever logged.
import { z } from 'zod';
import { DECISION_AT_MAX, DECISION_AT_MIN } from '../core/payload.ts';

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const uuid = z.string().regex(UUID);
const instant = z.number().int().min(DECISION_AT_MIN).max(DECISION_AT_MAX);

/** The parent of a published update. The API builds the same object (status/updates.ts `statusUpdatePayload`); a test pins both. */
export const StatusUpdateNotifySchema = z.strictObject({
  v: z.literal(1),
  source: z.literal('status_update'),
  pageId: uuid,
  updateId: uuid,
});
export type StatusUpdateNotify = z.infer<typeof StatusUpdateNotifySchema>;

const UpdateSubject = z.strictObject({ type: z.literal('update'), updateId: uuid });
const MaintenanceSubject = z.strictObject({ type: z.literal('maintenance'), maintenanceId: uuid, startsAt: instant });

/**
 * What one message of the fan-out or the sweep is about (every channel: email, telegram, webhook). A maintenance message names the
 * start it announced: a window moved meanwhile is announced again (sweep.ts).
 */
export const StatusSubjectSchema = z.discriminatedUnion('type', [UpdateSubject, MaintenanceSubject]);
export type StatusSubject = z.infer<typeof StatusSubjectSchema>;

/**
 * T-381: the POST that confirms a webhook subscriber (written by the API's subscribe, public.controller.ts webhookSubscriptionPayload):
 * `webhook_confirm` carries the issue time the token is made from (links.ts webhookConfirmLink), `webhook_manage` (a confirmed URL
 * asked again) carries nothing. Never written by the fan-out (children.ts takes StatusSubjectSchema only).
 */
export const DeliverySubjectSchema = z.discriminatedUnion('type', [
  UpdateSubject,
  MaintenanceSubject,
  z.strictObject({ type: z.literal('webhook_confirm'), issuedAt: instant }),
  z.strictObject({ type: z.literal('webhook_manage') }),
]);
export type DeliverySubject = z.infer<typeof DeliverySubjectSchema>;

/** The group of a maintenance announcement: one per window and start, shared by all pages that show the window. */
export function maintenanceGroup(maintenanceId: string, startsAtMs: number): string {
  return `maintenance:${maintenanceId}:${String(startsAtMs)}`;
}

/**
 * The group of the children of one message (the `parent` of the payload), the key of the fan-out index outbox_children_idx: the outbox
 * id of the update row, `maintenance:<window id>:<start in ms>` (there is no parent row for a maintenance announcement), or
 * `subscription:<subscriber id>:<request time in ms>` (T-381, the confirmation POST of a webhook subscriber).
 */
const GROUP = /^(?:[1-9][0-9]{0,18}|(?:maintenance|subscription):[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}:[1-9][0-9]{0,15})$/;

/**
 * One message to one subscriber (a mail, a Telegram message or a webhook POST: the subscriber's type decides, read at send time);
 * unique by (parent, subscriberId) among the rows of a company (the fan-out and the sweep check it before they insert).
 */
export const StatusDeliverySchema = z.strictObject({
  v: z.literal(1),
  source: z.literal('delivery'),
  parent: z.string().regex(GROUP),
  pageId: uuid,
  subscriberId: uuid,
  subject: DeliverySubjectSchema,
});
export type StatusDelivery = z.infer<typeof StatusDeliverySchema>;

export type StatusMessage =
  | { readonly kind: 'status_update'; readonly payload: StatusUpdateNotify }
  | { readonly kind: 'status_delivery'; readonly payload: StatusDelivery };

export const STATUS_KIND = 'status_email';

/** The message of a `status_email` row, or null when the payload is not one of the two. */
export function readStatusMessage(payload: unknown): StatusMessage | null {
  const source: unknown = typeof payload === 'object' && payload !== null ? Reflect.get(payload, 'source') : undefined;
  if (source === 'status_update') {
    const parsed = StatusUpdateNotifySchema.safeParse(payload);
    return parsed.success ? { kind: 'status_update', payload: parsed.data } : null;
  }
  if (source === 'delivery') {
    const parsed = StatusDeliverySchema.safeParse(payload);
    return parsed.success ? { kind: 'status_delivery', payload: parsed.data } : null;
  }
  return null;
}

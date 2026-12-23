// Closed lists of the CHECK constraints of the ops area. An integration test compares them with the catalog, a unit test with @dozor/core
// and @dozor/contracts.
import { CHECK_KINDS, SERVICE_TYPES, SEVERITIES } from '../core/values.ts';

export const RUN_OUTCOMES = ['ok', 'fail', 'no_data'] as const;
export const ROUND_VERDICTS = ['fail', 'unconfirmed', 'ok', 'blind'] as const;
export const HEARTBEAT_EVENTS = ['ping', 'start', 'finish', 'fail'] as const;
export const LAYER_KINDS = ['primary', 'secondary'] as const;
export const OVERRIDE_KINDS = ['manual', 'swap'] as const;
export const SWAP_STATUSES = ['pending', 'accepted', 'declined', 'cancelled', 'expired'] as const;
export const INCIDENT_KINDS = ['check', 'agent_offline'] as const;
export const INCIDENT_STATUSES = ['triggered', 'acknowledged', 'resolved'] as const;
export const ESCALATION_WAITS = ['label', 'window', 'deleted_check', 'no_data', 'grouped'] as const;
export const ALERT_WAKES = ['none', 'owed', 'done'] as const;
export const EVENT_TYPES = ['opened', 'notified', 'acked', 'escalated', 'note', 'status_page', 'resolved', 'grouped'] as const;
export const POSTMORTEM_STATUSES = ['draft', 'review', 'published'] as const;
export const PUSH_ACTIONS = ['ACK', 'ESCALATE', 'SNOOZE'] as const;
export const NOTIFY_EVENTS = ['warning', 'critical', 'escalation', 'recovery', 'digest'] as const;
export const CHANNEL_TYPES = ['telegram', 'email', 'webhook', 'push'] as const;
export const PERSONAL_CHANNELS = ['push', 'telegram', 'email'] as const;
export const DEVICE_PLATFORMS = ['ios', 'android', 'web'] as const;
/**
 * `realtime` (T-310): an event for open sockets, published by the relay, never delivered to a person. `invite_email` (T-251): the letter of
 * an invite, `{v: 1, inviteId, locale, token}` with the token encrypted (migration 0004-03). `ownership_email` (T-427, for T-420): a letter
 * of an ownership transfer, `{v: 1, recipient, previousOwnerId, newOwnerId, locale}`; `telegram_moved_email` (T-427, for T-425): the letter
 * to an account whose Telegram moved to another account, `{v: 1, userId, locale}` (migration 0004-20). Both carry ids only.
 */
export const OUTBOX_KINDS = ['notify', 'webhook', 'status_email', 'realtime', 'invite_email', 'ownership_email', 'telegram_moved_email'] as const;
export const OUTBOX_STATUSES = ['pending', 'sent', 'failed', 'expired'] as const;
export const STATUS_UPDATE_STATES = ['investigating', 'identified', 'monitoring', 'resolved', 'maintenance'] as const;
export const SUBSCRIBER_TYPES = ['email', 'telegram', 'webhook', 'rss'] as const;
export const DEPLOY_SOURCES = ['ci', 'manual'] as const;
/** Once-only sends across workers (T-310). */
export const SCHEDULED_SEND_KINDS = ['digest', 'shift_reminder', 'slo_burn'] as const;

/**
 * Why a Telegram chat of the company refuses messages (T-300, migration 0004-05): CHAT_PROBLEMS of the worker (notifier/telegram/api.ts)
 * and CHAT_PROBLEM_KINDS of the contracts (@dozor/contracts/telegram, T-301) hold the same list.
 */
export const TELEGRAM_CHAT_PROBLEMS = ['bot_removed', 'no_rights', 'chat_not_found', 'topic_not_found', 'chat_migrated', 'bot_token_invalid'] as const;

/** Which column takes its values from which list: `table.column`. */
export const COLUMN_VALUES: Readonly<Record<string, readonly string[]>> = {
  'check_rounds.verdict': ROUND_VERDICTS,
  'heartbeat_runs.event': HEARTBEAT_EVENTS,
  'check_results.outcome': RUN_OUTCOMES,
  'schedule_layers.kind': LAYER_KINDS,
  'schedule_overrides.kind': OVERRIDE_KINDS,
  'swap_requests.status': SWAP_STATUSES,
  'policy_bindings.check_kind': CHECK_KINDS,
  'policy_bindings.severity': SEVERITIES,
  'incidents.kind': INCIDENT_KINDS,
  'incidents.severity': SEVERITIES,
  'incidents.status': INCIDENT_STATUSES,
  'incidents.escalation_waits': ESCALATION_WAITS,
  'incident_alerts.wake': ALERT_WAKES,
  'incident_events.type': EVENT_TYPES,
  'postmortems.status': POSTMORTEM_STATUSES,
  'ack_tokens.actions': PUSH_ACTIONS,
  'notification_channels.type': CHANNEL_TYPES,
  'routes.event': NOTIFY_EVENTS,
  'message_templates.event': NOTIFY_EVENTS,
  'message_templates.channel': CHANNEL_TYPES,
  'user_contacts.type': PERSONAL_CHANNELS,
  'devices.platform': DEVICE_PLATFORMS,
  'user_rules.severity': SEVERITIES,
  'outbox.kind': OUTBOX_KINDS,
  'outbox.status': OUTBOX_STATUSES,
  'status_updates.state': STATUS_UPDATE_STATES,
  'subscribers.type': SUBSCRIBER_TYPES,
  'deploys.source': DEPLOY_SOURCES,
  'scheduled_sends.kind': SCHEDULED_SEND_KINDS,
  'agent_discoveries.kind': SERVICE_TYPES,
  'telegram_chat_problems.problem': TELEGRAM_CHAT_PROBLEMS,
};

/** NOT NULL columns the database fills (`now()`): no default in the model. */
export const FILLED_BY_DATABASE: readonly string[] = ['created_at', 'updated_at', 'last_seen_at', 'at'];

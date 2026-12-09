// The scheduled sends (T-328): what the delivery (T-340) reads and renders, and the jobs the composition (worker.ts) starts. See README.md.
export {
  type DigestNotify,
  DigestNotifySchema,
  type EnvDigest,
  readScheduledMessage,
  SCHEDULED_SOURCES,
  type ScheduledMessage,
  type ShiftReminder,
  ShiftReminderSchema,
  type SloBurn,
  SloBurnSchema,
  type SloWarning,
} from './payload.ts';
export { digestTexts, type ShiftReminderFacts, shiftReminderTexts, type SloBurnFacts, sloBurnTexts, type Texts } from './render.ts';
export { BURN_AUDIENCES, type BurnAudience, type BurnPolicy, type DigestPolicy, INTERIM_BURN_POLICY, INTERIM_DIGEST_POLICY } from './params.ts';
export { DigestJob, type DigestJobOptions } from '../../jobs/digest/digest.ts';
export { ShiftReminderJob, type ShiftReminderJobOptions } from '../../jobs/reminders/reminders.ts';
export { SloBurnJob, type SloBurnJobOptions } from '../../jobs/slo-burn/burn.ts';

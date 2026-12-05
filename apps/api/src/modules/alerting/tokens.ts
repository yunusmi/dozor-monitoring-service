/** `AlertingStore` of store.ts: the SQL one, an in-memory stand-in in the HTTP tests. */
export const ALERTING_STORE = Symbol('dozor.alerting.store');
/** `SettingsStore` of settings-store.ts (alert rules and digest). */
export const SETTINGS_STORE = Symbol('dozor.alerting.settings');
/** `ChannelTester` of channel-test.ts. */
export const CHANNEL_TESTER = Symbol('dozor.alerting.tester');
/** `TelegramBots` of telegram.ts. */
export const TELEGRAM_BOTS = Symbol('dozor.alerting.telegram');

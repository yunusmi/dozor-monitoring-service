import { defineMessages } from '../i18n/messages';

/** Strings local to the shell landmarks and the desktop alerts (M13). Namespace `shell`. */
export const shellMessages = defineMessages('shell', {
  ru: {
    bottomActions: 'Действия',
    myProfile: 'Мой профиль',
    docs: 'Документация',
    // M13: the severity word is as in the mockup ("Critical: gateway не отвечает")
    alertCritical: 'Critical: {title}',
    alertWarning: 'Warning: {title}',
    alertBody: 'INC-{number} · {env}',
    alertBodyNoEnv: 'INC-{number}',
    alertMany: { one: '{count} новый инцидент', few: '{count} новых инцидента', many: '{count} новых инцидентов', other: '{count} новых инцидента' },
    alertManyBody: 'Откройте Dozor, чтобы посмотреть.',
  },
  en: {
    bottomActions: 'Actions',
    myProfile: 'My profile',
    docs: 'Documentation',
    alertCritical: 'Critical: {title}',
    alertWarning: 'Warning: {title}',
    alertBody: 'INC-{number} · {env}',
    alertBodyNoEnv: 'INC-{number}',
    alertMany: { one: '{count} new incident', other: '{count} new incidents' },
    alertManyBody: 'Open Dozor to see them.',
  },
});

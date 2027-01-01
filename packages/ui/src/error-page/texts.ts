// Texts of the error pages, word for word from design_handoffs/design_handoff_dozor/ERRORS.md (Russian first, English second).
// Data, not components: the web panel puts them into its i18n layer (features/states/messages.ts), and the static pages of the web
// server and the status page (T-540) are built from the same table, so nobody keeps a hand-made copy. `{t}` is the live countdown,
// `{time}` the planned end of maintenance, `{code}` the HTTP code. The tab titles live in tab-texts.ts (the panel needs them at start).

import { ERROR_PAGE_TAB_TEXTS } from './tab-texts';

const PAGE_TEXTS = {
  ru: {
    // 404
    notFoundTitle: 'Такой страницы нет',
    notFoundText: 'Возможно, в адресе опечатка или страница переехала',
    notFoundIncidentTitle: 'Такого инцидента нет',
    notFoundIncidentText: 'Возможно, он в другом окружении или компании, или у вас нет к нему доступа',
    notFoundStatusTitle: 'Такой статус-страницы нет',
    notFoundStatusText: 'Проверьте адрес: он выглядит как status.company.io или status.dozor.run/company',
    // 403
    forbiddenTitle: 'Нет доступа',
    forbiddenText: 'Эту страницу открывают с другой ролью. Попросите доступ у администратора компании',
    // 401
    signedOutTitle: 'Войдите ещё раз',
    signedOutText: 'Сессия закончилась. После входа вернём вас на эту же страницу',
    // 410
    goneTitle: 'Ссылка больше не работает',
    goneText: 'Ею уже воспользовались, или её срок вышел. Попросите новую у того, кто её прислал',
    // 429
    rateLimitedTitle: 'Слишком много запросов',
    rateLimitedText: 'Мы ненадолго притормозили. Продолжить можно через {t}',
    // 500: the phrase about checks and alerts stands only here, in the panel (ERRORS.md)
    serverTitle: 'Что-то сломалось у нас',
    serverText: 'Вы ни при чём. Проверки и алерты работают отдельно от этой страницы. Попробуйте ещё раз',
    // 502, 503, 504
    unavailableTitle: 'Dozor сейчас не отвечает',
    unavailableText: 'Скорее всего, это ненадолго. Страница проверит сама через {t}',
    maintenanceTitle: 'Плановые работы',
    maintenanceText: 'Панель ненадолго недоступна. Закончим примерно в {time}, страница откроется сама',
    // not in ERRORS.md: the same sentence when the planned end is not known
    maintenanceTextNoTime: 'Панель ненадолго недоступна. Страница откроется сама',
    offlineTitle: 'Нет интернета',
    offlineText: 'Проверьте соединение. Как только связь вернётся, страница откроется сама',
    updateTitle: 'Вышла новая версия',
    updateText: 'Страница открыта давно, а Dozor с тех пор обновился. Обновите её, и всё заработает',
    // buttons
    actionHome: 'На главную',
    actionBack: 'Назад',
    actionSignIn: 'Войти',
    actionRetry: 'Повторить',
    actionContact: 'Написать нам',
    actionCheckNow: 'Проверить сейчас',
    actionRefresh: 'Обновить страницу',
    actionRequestNew: 'Запросить новую',
    actionIncidents: 'К инцидентам',
    actionWhatIsDozor: 'Что такое Dozor',
    actionServiceStatus: 'К статусу сервисов',
    // frame
    errorCode: 'Ошибка {code}',
    poweredBy: 'Работает на Dozor',
    otherLanguage: 'English',
  },
  en: {
    notFoundTitle: 'This page doesn’t exist',
    notFoundText: 'There may be a typo in the address, or the page has moved',
    notFoundIncidentTitle: 'No such incident',
    notFoundIncidentText: 'It may be in another environment or company, or you may not have access to it',
    notFoundStatusTitle: 'No such status page',
    notFoundStatusText: 'Check the address: it looks like status.company.io or status.dozor.run/company',
    forbiddenTitle: 'No access',
    forbiddenText: 'This page needs a different role. Ask your company administrator for access',
    signedOutTitle: 'Sign in again',
    signedOutText: 'Your session has ended. After you sign in, we’ll bring you back to this page',
    goneTitle: 'This link no longer works',
    goneText: 'It has already been used, or it has expired. Ask whoever sent it for a new one',
    rateLimitedTitle: 'Too many requests',
    rateLimitedText: 'We’ve slowed things down for a moment. You can continue in {t}',
    serverTitle: 'Something broke on our side',
    serverText: 'It’s not you. Checks and alerts run separately from this page. Please try again',
    unavailableTitle: 'Dozor isn’t responding right now',
    unavailableText: 'It’s probably brief. This page will check again in {t}',
    maintenanceTitle: 'Planned maintenance',
    maintenanceText: 'The panel is briefly unavailable. We expect to finish around {time}, and the page will open by itself',
    maintenanceTextNoTime: 'The panel is briefly unavailable. The page will open by itself',
    offlineTitle: 'You’re offline',
    offlineText: 'Check your connection. The page will open by itself once you’re back online',
    updateTitle: 'A new version is out',
    updateText: 'This page has been open for a while and Dozor has been updated since. Refresh it to continue',
    actionHome: 'Go home',
    actionBack: 'Back',
    actionSignIn: 'Sign in',
    actionRetry: 'Try again',
    actionContact: 'Contact us',
    actionCheckNow: 'Check now',
    actionRefresh: 'Refresh the page',
    actionRequestNew: 'Request a new one',
    actionIncidents: 'To incidents',
    actionWhatIsDozor: 'What is Dozor',
    actionServiceStatus: 'To service status',
    errorCode: 'Error {code}',
    poweredBy: 'Powered by Dozor',
    otherLanguage: 'Русский',
  },
} as const satisfies Record<'ru' | 'en', Record<string, string>>;

/** Every text of the error pages, the tab titles included. */
export const ERROR_PAGE_TEXTS = {
  ru: { ...PAGE_TEXTS.ru, ...ERROR_PAGE_TAB_TEXTS.ru },
  en: { ...PAGE_TEXTS.en, ...ERROR_PAGE_TAB_TEXTS.en },
} as const;

export type ErrorPageTextKey = keyof (typeof ERROR_PAGE_TEXTS)['ru'];

/** The address of the "Contact us" button and of the footer. */
export const ERROR_PAGE_CONTACT = 'contact@dozor.run';
